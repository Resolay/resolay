import type { Task } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  taskAction,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: { credentials: Credentials; id: string };
let bob: { credentials: Credentials; id: string };
let shared: string;
let hidden: string;
let numbers = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = await person(workspace, "alice");
  bob = await person(workspace, "bob");
  shared = (await createProject(workspace, alice.credentials, "ENG")).id;
  hidden = (await createProject(workspace, alice.credentials, "SEC")).id;
  await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
});

function address(): string {
  numbers += 1;
  return `https://github.com/acme/web/pull/${numbers}`;
}

function linked(
  url: string,
  projectId = shared,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  return newTask(workspace, alice.credentials, {
    projectId,
    title: "Export",
    pullRequests: [{ url }],
    ...fields,
  });
}

async function found(
  parameter: string,
  value: string,
  { as = alice, rest = "" } = {},
) {
  const { data, nextCursor } = await listTasks(
    workspace,
    as.credentials,
    `${new URLSearchParams({ [parameter]: value })}${rest}`,
  );
  return { ids: data.map(({ id }) => id).sort(), nextCursor };
}

const all = (...tasks: Task[]) => ({
  ids: tasks.map(({ id }) => id).sort(),
  nextCursor: null,
});

describe.each(["pullRequest", "q"])("tasks found by %s", (parameter) => {
  test("an address finds every task that links it, in any letter case and with anything after the number", async () => {
    const url = address();
    const tasks = [await linked(url), await linked(url, hidden)] as const;
    await linked(address());
    await linked(url.replace("acme/web", "acme/api"));
    await linked(url.replace("acme/web", "other/web"));
    for (const given of [
      url,
      url.replace("acme/web", "Acme/WEB"),
      `${url}/files?diff=split#r1`,
      `${url}/files?w=1&-x`,
    ]) {
      expect([given, await found(parameter, given)]).toEqual([
        given,
        all(...tasks),
      ]);
    }
    expect(await found(parameter, address())).toEqual(all());
  });

  test("an unlinked address no longer finds the task, and linking it again does", async () => {
    const url = address();
    const target = await linked(url);
    const patch = (body: Record<string, unknown>) =>
      patchTask(workspace, alice.credentials, target.id, body);
    written(await patch({ removePullRequests: [url] }));
    expect(await found(parameter, url)).toEqual(all());
    written(await patch({ pullRequests: [{ url }] }));
    expect(await found(parameter, url)).toEqual(all(target));
  });

  test("the other filters still apply", async () => {
    const url = address();
    const urgent = await linked(url, shared, { priority: 1 });
    const elsewhere = await linked(url, hidden);
    const archived = await linked(url);
    await taskAction(workspace, alice.credentials, archived.id, "archive");
    const narrowed = (rest: string) => found(parameter, url, { rest });
    expect(await narrowed("")).toEqual(all(urgent, elsewhere));
    expect(await narrowed("&project=SEC")).toEqual(all(elsewhere));
    expect(await narrowed("&priority=1")).toEqual(all(urgent));
    expect(await narrowed("&archived=true")).toEqual(all(archived));
  });

  test("a task that the caller cannot read is not found and leaves no trace in the pages", async () => {
    const url = address();
    const visible = await linked(url);
    const secret = await linked(url, hidden);
    const onlySecret = address();
    await linked(onlySecret, hidden);
    for (const sort of ["createdAt", "-createdAt"]) {
      const rest = `&limit=1&sort=${sort}`;
      expect(await found(parameter, url, { as: bob, rest })).toEqual(
        all(visible),
      );
    }
    expect(await found(parameter, onlySecret, { as: bob })).toEqual(all());
    expect(await found(parameter, url)).toEqual(all(visible, secret));
  });
});

describe("other forms of an address", () => {
  test.each([
    "acme/web#128",
    "128",
    "http://github.com/acme/web/pull/128",
    "https://example.org/acme/web/pull/128",
    "https://github.com/acme/web/issues/128",
  ])("%s is refused in pullRequest and is plain text in q", async (given) => {
    await linked("https://github.com/acme/web/pull/128");
    refused(
      await send(
        workspace.app,
        "GET",
        `/api/v1/tasks?${new URLSearchParams({ pullRequest: given })}`,
        { as: alice.credentials },
      ),
      "validation",
    );
    expect(await found("q", given)).toEqual(all());
  });

  test("an address in q finds the linked tasks and the tasks whose text has it, in one piece or as separate words", async () => {
    const url = address();
    const target = await linked(url);
    const [inOnePiece, asWords] = [
      await newTask(workspace, alice.credentials, {
        projectId: shared,
        title: "Import",
        description: `Continues ${url} for imports.`,
      }),
      await newTask(workspace, alice.credentials, {
        projectId: shared,
        title: "Mirror",
        description: `Fetch ${url.replace("https:/", "")} over https`,
      }),
    ];
    expect(await found("q", url)).toEqual(all(target, inOnePiece, asWords));
    expect(await found("pullRequest", url)).toEqual(all(target));
  });
});
