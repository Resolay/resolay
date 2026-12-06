import { OAuthError, OAuthTokenResponse, type Scope } from "@resolay/schema";

export type ClientCredentials = {
  clientId: string;
  clientSecret: string;
  scopes?: readonly Scope[];
};

export type Authorize = (
  attempt: (authorization: string | null) => Promise<Response>,
) => Promise<Response>;

type AccessToken = { authorization: string; expiresAt: number };

type TokenState =
  | { kind: "empty" }
  | { kind: "fetching"; token: Promise<AccessToken> }
  | { kind: "held"; token: AccessToken };

const agentScopes: readonly Scope[] = ["read", "tasks:write", "comments:write"];

const refreshWindowMs = 60_000;

export class OAuthTokenError extends Error {
  readonly status: number;
  readonly error: OAuthError["error"] | null;
  readonly errorDescription: string | null;

  constructor(status: number, body: OAuthError | null, statusText: string) {
    const description = body?.error_description ?? null;
    super(
      body === null
        ? statusText || `HTTP ${status}`
        : [body.error, description].filter(Boolean).join(": "),
    );
    this.name = "OAuthTokenError";
    this.status = status;
    this.error = body?.error ?? null;
    this.errorDescription = description;
  }
}

export function clientCredentialsAuthorization(
  tokenUrl: string,
  send: typeof fetch,
  { clientId, clientSecret, scopes = agentScopes }: ClientCredentials,
): Authorize {
  let state: TokenState = { kind: "empty" };
  const headers = {
    authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`,
    "content-type": "application/x-www-form-urlencoded",
  };
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    scope: scopes.join(" "),
  }).toString();

  async function requestToken(): Promise<AccessToken> {
    const requestedAt = Date.now();
    const response = await send(tokenUrl, { method: "POST", headers, body });
    if (!response.ok) {
      const body = OAuthError.safeParse(
        await response.json().catch(() => null),
      );
      throw new OAuthTokenError(
        response.status,
        body.success ? body.data : null,
        response.statusText,
      );
    }
    const issued = OAuthTokenResponse.parse(await response.json());
    return {
      authorization: `Bearer ${issued.access_token}`,
      expiresAt: requestedAt + issued.expires_in * 1000,
    };
  }

  function fetchToken(): Promise<AccessToken> {
    const token = requestToken().then(
      (held) => {
        state = { kind: "held", token: held };
        return held;
      },
      (error: unknown) => {
        state = { kind: "empty" };
        throw error;
      },
    );
    state = { kind: "fetching", token };
    return token;
  }

  function usableToken(rejected: AccessToken | null): Promise<AccessToken> {
    if (state.kind === "fetching") return state.token;
    if (
      state.kind === "held" &&
      state.token !== rejected &&
      state.token.expiresAt - Date.now() >= refreshWindowMs
    ) {
      return Promise.resolve(state.token);
    }
    return fetchToken();
  }

  return async (attempt) => {
    const token = await usableToken(null);
    const response = await attempt(token.authorization);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    return attempt((await usableToken(token)).authorization);
  };
}
