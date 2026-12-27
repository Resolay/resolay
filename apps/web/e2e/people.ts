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
  api: Client;
  credentials: { email: string; password: string };
};

export type Person = {
  displayName: string;
  handle: string;
  email: string;
  password: string;
  role: WorkspaceRole;
};

export function fromTheApp(address: string = ownAddress()): Client {
  return createClient({
    baseUrl: serverUrl.origin,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", serverUrl.origin);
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

export async function workspace() {
  const api = await signedInApi(admin);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  return { api, project };
}

export async function newReader(
  api: Client,
  project: Project,
  name?: string,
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
  return { user, api: await signedInApi(credentials, address), credentials };
}

export async function joinByInvite(
  api: Client,
  person: Person,
  address: string = ownAddress(),
): Promise<User> {
  const invite = await api.request(createInviteRoute, {
    body: { email: person.email, role: person.role },
  });
  const token = new URLSearchParams(new URL(invite.url).hash.slice(1)).get(
    "token",
  );
  if (token === null) throw new Error("An invite URL carries its token");
  return fromTheApp(address).request(acceptInviteWithTokenRoute, {
    body: {
      token,
      handle: person.handle,
      displayName: person.displayName,
      password: person.password,
    },
  });
}
