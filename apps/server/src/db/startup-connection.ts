import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";

export type DatabaseConnectRetry = { attempts: number; waitSeconds: number };

const transientCodes = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "57P03",
  "53300",
]);

const connectTimeoutMessages = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
]);

const codeOf = (value: unknown): string | undefined =>
  typeof value === "object" &&
  value !== null &&
  "code" in value &&
  typeof value.code === "string"
    ? value.code
    : undefined;

function retryableReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (connectTimeoutMessages.has(error.message)) return "connect timeout";
  const addressAttempts = error instanceof AggregateError ? error.errors : [];
  return [error, ...addressAttempts]
    .map(codeOf)
    .find((code) => code !== undefined && transientCodes.has(code));
}

function databaseAddress(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  return `${url.hostname}:${url.port || "5432"}${url.pathname}`;
}

export async function connectWithRetry(
  pool: Pick<pg.Pool, "connect">,
  databaseUrl: string,
  { attempts, waitSeconds }: DatabaseConnectRetry,
): Promise<void> {
  const address = databaseAddress(databaseUrl);
  for (let attempt = 1; ; attempt++) {
    try {
      (await pool.connect()).release();
      return;
    } catch (error) {
      const reason = retryableReason(error);
      if (reason === undefined) throw error;
      if (attempt === attempts) {
        throw new Error(
          `Database ${address} not reachable after ${attempts} attempts: ${reason}`,
        );
      }
      process.stderr.write(
        `Database ${address} not reachable (attempt ${attempt} of ${attempts}): ${reason}, retrying in ${waitSeconds}s\n`,
      );
      await sleep(waitSeconds * 1000);
    }
  }
}
