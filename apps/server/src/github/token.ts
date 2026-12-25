import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { z } from "zod";

export type GitHubApp = { clientId: string; privateKey: KeyObject };

export type TokenScope = { installationId: number } & (
  | { kind: "repository"; repositoryId: number }
  | { kind: "list" }
);

export type InstallationToken = { token: string; renewAt: number };

const clockDriftSeconds = 60;
const appTokenLifetimeSeconds = 600;
const renewBeforeEndMs = 5 * 60_000;

function encoded(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function rsaKeyOf(pem: string | null): KeyObject | null {
  try {
    const key = createPrivateKey(pem ?? "");
    return key.asymmetricKeyType === "rsa" ? key : null;
  } catch {
    return null;
  }
}

export function appToken({ clientId, privateKey }: GitHubApp, now: number) {
  const issuedAt = Math.floor(now / 1000) - clockDriftSeconds;
  const claims = {
    iss: clientId,
    iat: issuedAt,
    exp: issuedAt + appTokenLifetimeSeconds,
  };
  const unsigned = `${encoded({ alg: "RS256", typ: "JWT" })}.${encoded(claims)}`;
  const signature = sign("sha256", Buffer.from(unsigned), privateKey);
  return `${unsigned}.${signature.toString("base64url")}`;
}

export function tokenRequest(scope: TokenScope) {
  return scope.kind === "list"
    ? { permissions: { metadata: "read" } }
    : {
        repository_ids: [scope.repositoryId],
        permissions: {
          metadata: "read",
          pull_requests: "read",
          checks: "read",
          statuses: "read",
        },
      };
}

const TokenAnswer = z
  .object({ token: z.string().min(1), expires_at: z.iso.datetime() })
  .transform(({ token, expires_at }) => ({
    token,
    renewAt: Date.parse(expires_at) - renewBeforeEndMs,
  }));

export function installationToken(body: unknown): InstallationToken | null {
  return TokenAnswer.safeParse(body).data ?? null;
}
