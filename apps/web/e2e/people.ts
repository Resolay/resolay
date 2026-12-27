import {
  acceptInviteWithTokenRoute,
  createInviteRoute,
  instanceRoute,
  listProjectsRoute,
  type Project,
  setProjectMemberRoute,
  setupRoute,
  type User,
  type WorkspaceRole,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import {
  admin,
  forwardedFor,
  ownAddress,
  serverUrl,
  setupToken,
  uniqueSuffix,
  workspaceName,
} from "./instance.ts";
import { passphrases } from "./passphrases.ts";

export type Reader = {
  user: User;
  api: Awaited<ReturnType<typeof signedInApi>>;
  credentials: { email: string; password: string };
};

export type Person = {
  displayName: string;
  handle: string;
  email: string;
  password: string;
  role: WorkspaceRole;
};

export function fromTheApp(address = ownAddress(), base = serverUrl): Client {
  return createClient({
    baseUrl: base.origin,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", base.origin);
      headers.set(forwardedFor, address);
      return fetch(input, { ...init, headers });
    },
  });
}

export async function ensureWorkspace() {
  const app = fromTheApp();
  if (!(await app.request(instanceRoute)).setupComplete) {
    const { email, handle, displayName, password } = admin;
    await app.request(setupRoute, {
      body: {
        token: setupToken,
        workspaceName,
        admin: { email, handle, displayName, password },
      },
    });
  }
}

export async function workspace(base = serverUrl) {
  const api = await signedInApi(admin, undefined, base);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  return { api, project };
}

export async function newReader(
  api: Client,
  project: Project,
  name?: string,
  base = serverUrl,
): Promise<Reader> {
  const suffix = uniqueSuffix(8);
  const credentials = {
    email: `reader-${suffix}@example.test`,
    password: passphrases.reader,
  };
  const address = ownAddress();
  const user = await joinByInvite(
    api,
    {
      ...credentials,
      handle: `reader-${suffix}`,
      displayName: name ?? `Reader ${suffix}`,
      role: "member",
    },
    address,
  );
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: user.id },
    body: { role: "member" },
  });
  const reader = await signedInApi(credentials, address, base);
  return { user, api: reader, credentials };
}

export async function joinByInvite(
  api: Client,
  person: Person,
  address: string = ownAddress(),
): Promise<User> {
  const invite = await api.request(createInviteRoute, {
    body: { email: person.email, role: person.role },
  });
  const url = new URL(invite.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  if (token === null) throw new Error("An invite URL carries its token");
  return fromTheApp(address, url).request(acceptInviteWithTokenRoute, {
    body: {
      token,
      handle: person.handle,
      displayName: person.displayName,
      password: person.password,
    },
  });
}
