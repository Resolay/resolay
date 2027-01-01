import { randomUUID } from "node:crypto";
import { Milestone, MilestoneList, RequiredWorkPage } from "@resolay/schema";
import { expect } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import { planningWorld } from "./initiative-fixtures.ts";

export function milestoneOf(sent: Sent, status: number) {
  expect(sent.status, sent.text).toBe(status);
  const item = Milestone.parse(sent.body);
  expect(sent.body).toEqual(item);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  expect(sent.headers.get("Cache-Control")).toBe("private, no-store");
  return item;
}

export async function milestoneWorld() {
  const w = await planningWorld();
  const { app, pool } = w.workspace;
  const body = {
    name: "Beta",
    targetOn: "2027-02-28",
    taskIds: [w.tasks.sign, w.tasks.mail],
  };
  const path = (of: string) => `/api/v1/outcomes/${of}/milestones`;
  const list = (as: Credentials, query = "", of: string = w.home) =>
    send(app, "GET", path(of) + query, { as });
  const setTag = async (as: Credentials, of?: string) =>
    MilestoneList.parse((await list(as, "", of)).body).etag;
  const write =
    (method: "POST" | "PATCH") =>
    (as: Credentials, to: string, tag: string, key: string, sent: object) =>
      send(app, method, to, {
        as,
        body: sent,
        headers: { "Idempotency-Key": key, "If-Match": tag },
      });
  const create = (
    as: Credentials,
    tag: string,
    key: string,
    change: object = {},
    of: string = w.home,
  ) => write("POST")(as, path(of), tag, key, { ...body, ...change });
  const edit = (
    as: Credentials,
    { id, etag }: Pick<Milestone, "id" | "etag">,
    change: object,
    key: string = randomUUID(),
  ) => write("PATCH")(as, `/api/v1/milestones/${id}`, etag, key, change);
  const get = (as: Credentials, id: string, rest = "") =>
    send(app, "GET", `/api/v1/milestones/${id}${rest}`, { as });
  const tasksOf = async (as: Credentials, id: string, query = "") => {
    const sent = await get(as, id, `/tasks${query}`);
    expect(sent.status, sent.text).toBe(200);
    return RequiredWorkPage.parse(sent.body);
  };
  const count = async () =>
    (await pool.query("select from milestone")).rowCount;
  const created = async (change: object = {}) =>
    milestoneOf(
      await create(w.mia, await setTag(w.mia), randomUUID(), change),
      201,
    );
  return {
    ...{ ...w, body, path, list, setTag, create, edit, get, tasksOf },
    ...{ count, created },
  };
}
