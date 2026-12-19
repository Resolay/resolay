import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { type FakeLogin, fakeAuthentikLogin } from "./fake-authentik-login.ts";

export type FakeUser = {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  groups?: string[];
};

type PendingCode = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
  user: FakeUser;
};

export type FakeOidcProvider = {
  origin: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  signInAs(user: FakeUser): void;
  idTokenCarriesProfile: boolean;
  idTokenOverrides: Record<string, unknown>;
  userinfoRequests: number;
  discoveryRequests: number;
  accessHeaderRequests: number;
  unknownRequests: number;
  close(): Promise<void>;
};

export type FakeOidcOptions = { login?: FakeLogin<FakeUser> };

const accessHeaders = ["cf-access-client-id", "cf-access-client-secret"];

const clientId = "resolay-client";
const clientSecret = "fake-client-secret-value";
const keyId = "fake-key-1";

function respond(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function clientCredentials(
  request: IncomingMessage,
  form: URLSearchParams,
): { id: string | null; secret: string | null } {
  const [, basic] =
    /^Basic (.+)$/.exec(request.headers.authorization ?? "") ?? [];
  if (basic) {
    const [id = "", secret = ""] = Buffer.from(basic, "base64")
      .toString("utf8")
      .split(":")
      .map(decodeURIComponent);
    return { id, secret };
  }
  return { id: form.get("client_id"), secret: form.get("client_secret") };
}

function profileOf(user: FakeUser): Omit<FakeUser, "sub"> {
  const { sub: _subject, ...profile } = user;
  return profile;
}

export async function startFakeOidcProvider(
  applicationSlug: string,
  options: FakeOidcOptions = {},
): Promise<FakeOidcProvider> {
  const login = options.login ? fakeAuthentikLogin(options.login) : null;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: keyId,
    alg: "RS256",
    use: "sig",
  };
  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, FakeUser>();
  let currentUser: FakeUser | null = null;

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const issuer = `${origin}/application/o/${applicationSlug}/`;
  const endpoints = {
    authorize: `${origin}/application/o/authorize/`,
    token: `${origin}/application/o/token/`,
    userinfo: `${origin}/application/o/userinfo/`,
    jwks: `${issuer}jwks/`,
  };

  const provider: FakeOidcProvider = {
    origin,
    issuer,
    clientId,
    clientSecret,
    signInAs(user) {
      currentUser = user;
    },
    idTokenCarriesProfile: true,
    idTokenOverrides: {},
    userinfoRequests: 0,
    discoveryRequests: 0,
    accessHeaderRequests: 0,
    unknownRequests: 0,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };

  async function token(request: IncomingMessage, response: ServerResponse) {
    const form = new URLSearchParams(await text(request));
    const client = clientCredentials(request, form);
    if (client.id !== clientId || client.secret !== clientSecret) {
      return respond(response, 401, { error: "invalid_client" });
    }
    const pending = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    if (
      form.get("grant_type") !== "authorization_code" ||
      !pending ||
      pending.redirectUri !== form.get("redirect_uri") ||
      pending.codeChallenge !== s256(form.get("code_verifier") ?? "")
    ) {
      return respond(response, 400, { error: "invalid_grant" });
    }
    const accessToken = randomBytes(24).toString("base64url");
    accessTokens.set(accessToken, pending.user);
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: issuer,
      aud: clientId,
      sub: pending.user.sub,
      iat: now,
      exp: now + 300,
      ...(provider.idTokenCarriesProfile ? profileOf(pending.user) : {}),
      ...(pending.nonce === null ? {} : { nonce: pending.nonce }),
      ...provider.idTokenOverrides,
    })
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .sign(privateKey);
    respond(response, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken,
    });
  }

  function authorize(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
  ) {
    const query = url.searchParams;
    const scopes = (query.get("scope") ?? "").split(" ");
    const redirectUri = query.get("redirect_uri");
    const codeChallenge = query.get("code_challenge");
    const signedIn = currentUser;
    if (
      query.get("client_id") !== clientId ||
      query.get("response_type") !== "code" ||
      query.get("code_challenge_method") !== "S256" ||
      !scopes.includes("openid") ||
      !redirectUri ||
      !codeChallenge ||
      (!login && !signedIn)
    ) {
      return respond(response, 400, { error: "invalid_request" });
    }
    const callbackFor = (user: FakeUser) => {
      const code = randomBytes(16).toString("base64url");
      codes.set(code, {
        clientId,
        redirectUri,
        codeChallenge,
        nonce: query.get("nonce"),
        user,
      });
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", code);
      const state = query.get("state");
      if (state !== null) callback.searchParams.set("state", state);
      return callback.href;
    };
    if (login) return login.begin(request, response, callbackFor);
    if (signedIn) {
      response.writeHead(302, { location: callbackFor(signedIn) });
      response.end();
    }
  }

  function userinfo(request: IncomingMessage, response: ServerResponse) {
    provider.userinfoRequests += 1;
    const [, accessToken = ""] =
      /^Bearer (.+)$/.exec(request.headers.authorization ?? "") ?? [];
    const user = accessTokens.get(accessToken);
    if (!user) return respond(response, 401, { error: "invalid_token" });
    respond(response, 200, user);
  }

  server.on("request", (request, response) => {
    if (accessHeaders.some((name) => request.headers[name] !== undefined)) {
      provider.accessHeaderRequests += 1;
    }
    const url = new URL(request.url ?? "/", origin);
    if (login?.handles(url)) {
      void login
        .handle(request, response, url)
        .catch((error: unknown) =>
          respond(response, 500, { error: String(error) }),
        );
      return;
    }
    const route = `${request.method} ${url.origin}${url.pathname}`;
    const handled = {
      [`GET ${issuer}.well-known/openid-configuration`]: () => {
        provider.discoveryRequests += 1;
        respond(response, 200, {
          issuer,
          authorization_endpoint: endpoints.authorize,
          token_endpoint: endpoints.token,
          userinfo_endpoint: endpoints.userinfo,
          jwks_uri: endpoints.jwks,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_post",
            "client_secret_basic",
          ],
        });
      },
      [`GET ${endpoints.jwks}`]: () => respond(response, 200, { keys: [jwk] }),
      [`GET ${endpoints.authorize}`]: () => authorize(request, url, response),
      [`POST ${endpoints.token}`]: () => token(request, response),
      [`GET ${endpoints.userinfo}`]: () => userinfo(request, response),
    }[route];
    if (!handled) {
      provider.unknownRequests += 1;
      return respond(response, 404, { error: "not_found" });
    }
    void Promise.resolve(handled()).catch((error: unknown) =>
      respond(response, 500, { error: String(error) }),
    );
  });

  return provider;
}
