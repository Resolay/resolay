import type { ClientOptions } from "./client.ts";

export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentError";
  }
}

const setUrl = "Set RESOLAY_URL.";

const credentialsToSet =
  "Set RESOLAY_TOKEN for a person, or RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET for an agent";

function credentialOrFix(
  token: string,
  clientId: string,
  clientSecret: string,
): ClientOptions | string {
  if (token && (clientId || clientSecret)) {
    return `${credentialsToSet}, not both.`;
  }
  if (token) return { token };
  if (clientId && clientSecret) return { clientId, clientSecret };
  if (clientId) return "Set RESOLAY_CLIENT_SECRET with RESOLAY_CLIENT_ID.";
  if (clientSecret) return "Set RESOLAY_CLIENT_ID with RESOLAY_CLIENT_SECRET.";
  return `${credentialsToSet}.`;
}

function fetchAcceptsHeader(name: string, value: string): boolean {
  try {
    new Headers([[name, value]]);
    return true;
  } catch {
    return false;
  }
}

function headersFromEnv(list: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [index, entry] of list.split(",").entries()) {
    const position = `RESOLAY_HEADERS entry ${index + 1}`;
    const equals = entry.indexOf("=");
    if (equals === -1) {
      throw new EnvironmentError(`Write ${position} as name=value.`);
    }
    const name = entry.slice(0, equals).trim();
    if (!fetchAcceptsHeader(name, "")) {
      throw new EnvironmentError(`Give ${position} a valid header name.`);
    }
    let value: string;
    try {
      value = decodeURIComponent(entry.slice(equals + 1).trim());
    } catch {
      throw new EnvironmentError(
        `Fix the percent-encoding of the value of ${name} in ${position}.`,
      );
    }
    if (!fetchAcceptsHeader(name, value)) {
      throw new EnvironmentError(
        `The value of ${name} in ${position} is not a valid header value.`,
      );
    }
    headers[name] = value;
  }
  return headers;
}

export function clientOptionsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ClientOptions {
  const {
    RESOLAY_URL: baseUrl = "",
    RESOLAY_TOKEN: token = "",
    RESOLAY_CLIENT_ID: clientId = "",
    RESOLAY_CLIENT_SECRET: clientSecret = "",
    RESOLAY_HEADERS: headerList = "",
  } = env;
  const credential = credentialOrFix(token, clientId, clientSecret);
  if (typeof credential === "string") {
    throw new EnvironmentError(
      baseUrl ? credential : `${setUrl} ${credential}`,
    );
  }
  if (!baseUrl) throw new EnvironmentError(setUrl);
  return {
    baseUrl,
    ...credential,
    ...(headerList.trim() ? { headers: headersFromEnv(headerList) } : {}),
  };
}
