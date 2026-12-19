import { randomBytes } from "node:crypto";
import {
  acceptInviteRoute,
  createInviteRoute,
  listProjectsRoute,
  type Project,
  setProjectMemberRoute,
  type User,
  type WorkspaceRole,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";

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

const fromTheApp = createClient({
  baseUrl: serverUrl.origin,
  fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", serverUrl.origin);
    return fetch(input, { ...init, headers });
  },
});

export async function workspace() {
  const api = await signedInApi(admin);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  return { api, project };
}

export async function newReader(
  api: Client,
  project: Project,
): Promise<Reader> {
  const suffix = randomBytes(4).toString("hex");
  const credentials = {
    email: `reader-${suffix}@example.test`,
    password: "inbox correct horse battery",
  };
  const user = await joinByInvite(api, {
    ...credentials,
    handle: `reader-${suffix}`,
    displayName: `Reader ${suffix}`,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: user.id },
    body: { role: "member" },
  });
  return { user, api: await signedInApi(credentials), credentials };
}

export async function joinByInvite(api: Client, person: Person): Promise<User> {
  const invite = await api.request(createInviteRoute, {
    body: { email: person.email, role: person.role },
  });
  const token = new URLSearchParams(new URL(invite.url).hash.slice(1)).get(
    "token",
  );
  if (token === null) throw new Error("An invite URL carries its token");
  return fromTheApp.request(acceptInviteRoute, {
    params: { token },
    body: {
      handle: person.handle,
      displayName: person.displayName,
      password: person.password,
    },
  });
}
