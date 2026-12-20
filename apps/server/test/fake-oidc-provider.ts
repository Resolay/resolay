import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { TokenEndpointAuthMethod } from "@resolay/schema";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { type FakeLogin, fakeAuthentikLogin } from "./fake-authentik-login.ts";
import { loopbackTls } from "./loopback-tls.ts";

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

type IssuerLayout = (listeningOrigin: string) => {
  origin: string;
  issuer: string;
  discovery: string;
  endpoints: {
    authorize: string;
    token: string;
    userinfo: string;
    jwks: string;
  };
};

function authentikLayout(applicationSlug: string): IssuerLayout {
  return (origin) => {
    const issuer = `${origin}/application/o/${applicationSlug}/`;
    return {
      origin,
      issuer,
      discovery: `${issuer}.well-known/openid-configuration`,
      endpoints: {
        authorize: `${origin}/application/o/authorize/`,
        token: `${origin}/application/o/token/`,
        userinfo: `${origin}/application/o/userinfo/`,
        jwks: `${issuer}jwks/`,
      },
    };
  };
}

function oktaLayout(
  domain: string,
  authorizationServerId: string | null,
): IssuerLayout {
  return () => {
    const origin = `https://${domain}`;
    const issuer =
      authorizationServerId === null
        ? origin
        : `${origin}/oauth2/${authorizationServerId}`;
    const base =
      authorizationServerId === null ? `${origin}/oauth2/v1` : `${issuer}/v1`;
    return {
      origin,
      issuer,
      discovery: `${issuer}/.well-known/openid-configuration`,
      endpoints: {
        authorize: `${base}/authorize`,
        token: `${base}/token`,
        userinfo: `${base}/userinfo`,
        jwks: `${base}/keys`,
      },
    };
  };
}

export type FakeOidcProvider = {
  origin: string;
  listeningOrigin: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  signInAs(user: FakeUser): void;
  idTokenCarriesProfile: boolean;
  idTokenOverrides: Record<string, unknown>;
  discoveryOverrides: Record<string, unknown>;
  userinfoRequests: number;
  discoveryRequests: number;
  jwksRequests: number;
  accessHeaderRequests: number;
  unknownRequests: number;
  fetch: typeof fetch;
  close(): Promise<void>;
};

const accessHeaders = ["cf-access-client-id", "cf-access-client-secret"];

const clientId = "resolay-client";
const clientSecret = "fake-client-secret-value";
const keyId = "fake-key-1";

export type FakeOidcProviderOptions = {
  login?: FakeLogin<FakeUser>;
  tokenEndpointAuthMethods?: readonly TokenEndpointAuthMethod[];
  registeredTokenEndpointAuthMethod?: TokenEndpointAuthMethod;
};

export type FakeOidcOptions = FakeOidcProviderOptions;

const clientSecretAuthMethods = [
  "client_secret_basic",
  "client_secret_post",
] as const;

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
): {
  method: TokenEndpointAuthMethod;
  id: string | null;
  secret: string | null;
} | null {
  const authorization = request.headers.authorization;
  if (authorization === undefined) {
    return {
      method: "client_secret_post",
      id: form.get("client_id"),
      secret: form.get("client_secret"),
    };
  }
  const [, basic] = /^Basic (.+)$/i.exec(authorization) ?? [];
  if (!basic || form.has("client_secret")) return null;
  const [id = "", secret = ""] = Buffer.from(basic, "base64")
    .toString("utf8")
    .split(":")
    .map(decodeURIComponent);
  return { method: "client_secret_basic", id, secret };
}

function profileOf(user: FakeUser): Omit<FakeUser, "sub"> {
  const { sub: _subject, ...profile } = user;
  return profile;
}

export function startFakeOidcProvider(
  applicationSlug: string,
  options?: FakeOidcProviderOptions,
): Promise<FakeOidcProvider> {
  return startFakeProvider(authentikLayout(applicationSlug), options);
}

export function startFakeOktaProvider(
  domain: string,
  authorizationServerId: string | null,
  options?: FakeOidcProviderOptions,
): Promise<FakeOidcProvider> {
  return startFakeProvider(
    oktaLayout(domain, authorizationServerId),
    options,
    loopbackTls,
  );
}

async function startFakeProvider(
  layout: IssuerLayout,
  {
    tokenEndpointAuthMethods = clientSecretAuthMethods,
    registeredTokenEndpointAuthMethod,
    login: loginOptions,
  }: FakeOidcProviderOptions = {},
  tls?: typeof loopbackTls,
): Promise<FakeOidcProvider> {
  const login = loginOptions ? fakeAuthentikLogin(loginOptions) : null;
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

  const server = tls ? createHttpsServer(tls) : createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const listeningOrigin = `${tls ? "https" : "http"}://127.0.0.1:${port}`;
  const { origin, issuer, discovery, endpoints } = layout(listeningOrigin);
  const fetchUnrouted = fetch;

  const provider: FakeOidcProvider = {
    origin,
    listeningOrigin,
    issuer,
    clientId,
    clientSecret,
    signInAs(user) {
      currentUser = user;
    },
    idTokenCarriesProfile: true,
    idTokenOverrides: {},
    discoveryOverrides: {},
    userinfoRequests: 0,
    discoveryRequests: 0,
    jwksRequests: 0,
    accessHeaderRequests: 0,
    unknownRequests: 0,
    fetch: (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      return url.origin === origin
        ? fetchUnrouted(
            new Request(
              `${listeningOrigin}${url.pathname}${url.search}`,
              request,
            ),
          )
        : fetchUnrouted(request);
    },
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };

  async function token(request: IncomingMessage, response: ServerResponse) {
    const form = new URLSearchParams(await text(request));
    const client = clientCredentials(request, form);
    if (
      !client ||
      !tokenEndpointAuthMethods.includes(client.method) ||
      (registeredTokenEndpointAuthMethod !== undefined &&
        client.method !== registeredTokenEndpointAuthMethod) ||
      client.id !== clientId ||
      client.secret !== clientSecret
    ) {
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
      [`GET ${discovery}`]: () => {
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
          token_endpoint_auth_methods_supported: tokenEndpointAuthMethods,
          ...provider.discoveryOverrides,
        });
      },
      [`GET ${endpoints.jwks}`]: () => {
        provider.jwksRequests += 1;
        respond(response, 200, { keys: [jwk] });
      },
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
