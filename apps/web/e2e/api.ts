import { loginRoute, sessionCookieName } from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import { serverUrl } from "./instance.ts";

export async function signedInApi(credentials: {
  email: string;
  password: string;
}): Promise<Client> {
  let session: string | null = null;
  const fetchAsBrowser: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", serverUrl.origin);
    if (session !== null) headers.set("cookie", session);
    const response = await fetch(input, { ...init, headers });
    const issued = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${sessionCookieName}=`));
    if (issued !== undefined) session = issued.split(";", 1)[0] ?? null;
    return response;
  };
  const api = createClient({
    baseUrl: serverUrl.origin,
    fetch: fetchAsBrowser,
  });
  await api.request(loginRoute, { body: credentials });
  return api;
}
