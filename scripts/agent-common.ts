import { sessionCookieName } from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

export function sessionClient(baseUrl: string): Client {
  let cookie: string | undefined;
  return createClient({
    baseUrl,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", new URL(baseUrl).origin);
      if (cookie) headers.set("cookie", cookie);
      const response = await fetch(input, { ...init, headers });
      const set = response.headers
        .getSetCookie()
        .find((issued) => issued.startsWith(`${sessionCookieName}=`));
      if (set) cookie = set.split(";")[0];
      return response;
    },
  });
}

export type ListenAddress = { host: string; port: number };

const listenForm =
  /^(?:(?:\[(?<ipv6>[^\]]+)\]|(?<host>[^:[\]]+)):)?(?<port>\d{1,5})$/;

export function listenAddress(name: string, receiverUrl: URL): ListenAddress {
  const listen = process.env[name];
  if (!listen) {
    const defaultPort = receiverUrl.protocol === "https:" ? 443 : 80;
    return {
      host: "0.0.0.0",
      port: receiverUrl.port ? Number(receiverUrl.port) : defaultPort,
    };
  }
  const groups = listenForm.exec(listen)?.groups;
  const port = Number(groups?.port);
  if (!groups || port > 65535) {
    throw new Error(
      `Set ${name} to a port, host:port, or [IPv6 address]:port, not ${listen}.`,
    );
  }
  return { host: groups.ipv6 ?? groups.host ?? "0.0.0.0", port };
}
