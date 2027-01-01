import { randomUUID } from "node:crypto";
import { Initiative, InitiativeList } from "@resolay/schema";
import { expect } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { newTask, person } from "./task-fixtures.ts";

export function initiativeOf(sent: Sent, status: number) {
  expect(sent.status, sent.text).toBe(status);
  const item = Initiative.parse(sent.body);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  expect(sent.headers.get("Cache-Control")).toBe("private, no-store");
  return item;
}

export async function planningWorld() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const lou = await person(workspace, "lou");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  for (const { id } of [mia, lou, coder]) await setMember(workspace, "ENG", id);
  const hid = await createProject(workspace, lou.credentials, "HID");
  const projects = outcomes(workspace, lou.credentials);
  const project = async (name: string, teamIds: string[] = []) =>
    result(await projects.create({ name, leadTeamId: eng.id, teamIds }), 201)
      .id;
  const home = await project("App", [hid.id]);
  const docs = await project("Docs");
  const task = async (title: string, teamId: string, outcomeId: string) =>
    (await newTask(workspace, lou.credentials, { title, teamId, outcomeId }))
      .id;
  const tasks = {
    sign: await task("Sign up", eng.id, home),
    mail: await task("Send mail", eng.id, home),
    hidden: await task("Hidden", hid.id, home),
    foreign: await task("Elsewhere", eng.id, docs),
  };
  const body = {
    name: "Open the pilot",
    goal: "Anyone can sign up.",
    ownerId: mia.id,
    targetOn: "2027-03-31",
    taskIds: [tasks.sign, tasks.mail],
  };
  const path = (of: string = home) => `/api/v1/outcomes/${of}/initiatives`;
  const list = (as: Credentials, of?: string) =>
    send(workspace.app, "GET", path(of), { as });
  const setTag = async (as: Credentials) =>
    InitiativeList.parse((await list(as)).body).etag;
  const create = (
    as: Credentials,
    tag: string,
    key: string,
    change: object = {},
    of?: string,
  ) =>
    send(workspace.app, "POST", path(of), {
      as,
      body: { ...body, ...change },
      headers: { "Idempotency-Key": key, "If-Match": tag },
    });
  const edit = (
    as: Credentials,
    { id, etag }: Pick<Initiative, "id" | "etag">,
    change: object,
    key: string = randomUUID(),
  ) =>
    send(workspace.app, "PATCH", `/api/v1/initiatives/${id}`, {
      as,
      body: change,
      headers: { "Idempotency-Key": key, "If-Match": etag },
    });
  const get = (as: Credentials, id: string) =>
    send(workspace.app, "GET", `/api/v1/initiatives/${id}`, { as });
  const count = async () =>
    (await workspace.pool.query("select from initiative")).rowCount;
  return {
    workspace,
    mia: mia.credentials,
    miaId: mia.id,
    lou: lou.credentials,
    louId: lou.id,
    coder: await agentToken(workspace, coder),
    coderId: coder.id,
    eng,
    hid,
    projects,
    home,
    docs,
    tasks,
    body,
    path,
    list,
    setTag,
    create,
    edit,
    get,
    count,
  };
}
