import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "@resolay/mcp";
import { TaskDetail } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { githubLink } from "../src/github/client.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import {
  type Credentials,
  listen,
  loopbackAllowed,
  secretKey,
  send,
} from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  ageList,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import {
  eventsOf,
  listTasks,
  newTask,
  patchTask,
  person,
  readTask,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

const states = ["open", "merged", "closed"] as const;
const privateOne = "https://github.com/acme/web/pull/1";
const publicOne = "https://github.com/acme/api/pull/2";
const unlisted = "https://github.com/elsewhere/tool/pull/3";

async function teamWithGitHub() {
  const workspace = await setUpWorkspace();
  const hosted = await startGitHubWithApp();
  await storeGitHubApp(workspace, hosted.pem);
  const listRepositories = repositoryLister({
    db: database(workspace.pool),
    secretKey,
    github: githubLink(loopbackAllowed, { apiUrl: hosted.github.url }),
    now: () => new Date(),
  });
  const team = await createProject(workspace, workspace.admin, "ENG");
  const list = async () => {
    await ageList(workspace);
    await listRepositories();
  };
  return {
    workspace,
    hosted,
    list,
    linking: async (pulls: Record<string, string | null>) => {
      const task = await newTask(workspace, workspace.admin, {
        projectId: team.id,
        title: "Ship the export",
        pullRequests: Object.keys(pulls).map((url) => ({
          url,
          title: "Typed",
        })),
      });
      await list();
      for (const [url, state] of Object.entries(pulls)) {
        await workspace.pool.query(
          `UPDATE pull_request
           SET title = 'On GitHub', state = $2, draft = false, review_requested = false,
               review_decision = 'none', check_runs = 'none', commit_status = 'none', read_at = now()
           WHERE number = $1 AND $2::text IS NOT NULL`,
          [Number(url.split("/").at(-1)), state],
        );
      }
      return task;
    },
    ageListTo: (minutes: number) =>
      workspace.pool.query(
        "UPDATE github_app SET listed_at = now() - make_interval(mins => $1)",
        [minutes],
      ),
    found: async (as: Credentials) => {
      const pages = states.map((state) =>
        listTasks(workspace, as, `pullRequestState=${state}`),
      );
      return Object.fromEntries(
        (await Promise.all(pages)).map(({ data }, index) => [
          states[index],
          data.map(({ id, pullRequestState }) => [id, pullRequestState]),
        ]),
      );
    },
  };
}

test("a member, an agent and an MCP client see the same state of a task that links a private, a public and an unlisted repository, find it by that state alone, and see it change when the app loses a repository or its list gets old", async () => {
  const { workspace, hosted, list, linking, ageListTo, found } =
    await teamWithGitHub();
  const mia = await person(workspace, "mia");
  const outsider = await person(workspace, "omar");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  await setMember(workspace, "ENG", mia.id);
  await setMember(workspace, "ENG", coder.id);
  const readers = [mia.credentials, await agentToken(workspace, coder)];
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const baseUrl = await listen(workspace.app);
  await createMcpServer(createClient({ baseUrl, ...coder })).connect(theirs);
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await mcp.connect(mine);
  const called = async (name: string, args: Record<string, unknown>) => {
    const result = await mcp.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return Object(result.structuredContent);
  };
  const task = await linking({
    [privateOne]: "open",
    [publicOne]: "merged",
    [unlisted]: "open",
  });
  await linking({});

  const expectShown = async (
    state: (typeof states)[number] | null,
    details: Record<string, string | null>,
  ) => {
    const links = (detail: TaskDetail) =>
      Object.fromEntries(
        (detail.pullRequests ?? []).map((link) => [
          link.url,
          link.details?.state ?? null,
        ]),
      );
    const matches = Object.fromEntries(
      states.map((each) => [each, each === state ? [[task.id, state]] : []]),
    );
    for (const as of readers) {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${task.id}?include=pullRequests`,
        { as },
      );
      const detail = TaskDetail.parse(sent.body);
      expect(detail.pullRequestState).toBe(state);
      expect(links(detail)).toEqual(details);
      expect(await found(as)).toEqual(matches);
      const { data } = await listTasks(workspace, as);
      expect(data.find(({ id }) => id === task.id)?.pullRequestState).toBe(
        state,
      );
    }
    const got = TaskDetail.parse(
      await called("get_task", { id: task.id, include: "pullRequests" }),
    );
    expect(got.pullRequestState).toBe(state);
    expect(links(got)).toEqual(details);
    for (const each of states) {
      const { data } = await called("list_tasks", { pullRequestState: each });
      expect(data).toHaveLength(each === state ? 1 : 0);
    }
    expect(await found(outsider.credentials)).toEqual({
      open: [],
      merged: [],
      closed: [],
    });
  };

  await expectShown("open", {
    [privateOne]: "open",
    [publicOne]: "merged",
    [unlisted]: null,
  });
  hosted.repositories.splice(0, 1);
  await list();
  const afterTheLoss = {
    [privateOne]: null,
    [publicOne]: "merged",
    [unlisted]: null,
  };
  await expectShown("merged", afterTheLoss);
  await ageListTo(11);
  await expectShown(null, { ...afterTheLoss, [publicOne]: null });
});

test.each([
  ["open", { [privateOne]: "merged", [publicOne]: "open" }],
  ["merged", { [privateOne]: "closed", [publicOne]: "merged" }],
  ["closed", { [privateOne]: "closed", [publicOne]: null }],
  [null, { [privateOne]: null }],
])("the state is %s for the links %j", async (state, pulls) => {
  const { workspace, linking, found } = await teamWithGitHub();
  const task = await linking(pulls);
  expect(
    (await readTask(workspace, workspace.admin, task.id)).pullRequestState,
  ).toBe(state);
  expect(await found(workspace.admin)).toEqual(
    Object.fromEntries(
      states.map((each) => [each, each === state ? [[task.id, state]] : []]),
    ),
  );
});

test.each([
  [true, { [privateOne]: true }],
  [true, { [privateOne]: true, [publicOne]: true }],
  [false, { [privateOne]: true, [publicOne]: false }],
])("draft is %s when the open links are drafts %j", async (shown, drafts) => {
  const { workspace, linking, found } = await teamWithGitHub();
  const task = await linking(
    Object.fromEntries(Object.keys(drafts).map((url) => [url, "open"])),
  );
  for (const [url, draft] of Object.entries(drafts)) {
    await workspace.pool.query(
      "UPDATE pull_request SET draft = $2 WHERE number = $1",
      [Number(url.split("/").at(-1)), draft],
    );
  }
  const { data } = await listTasks(workspace, workspace.admin);
  for (const answer of [
    await readTask(workspace, workspace.admin, task.id),
    data.find(({ id }) => id === task.id),
  ]) {
    expect(answer?.pullRequestState).toBe("open");
    expect(answer?.pullRequestDraft).toBe(shown || undefined);
  }
  expect((await found(workspace.admin)).open).toHaveLength(1);
});

test("a write answers the state of now, also when it is replayed after the app lost the repository, and neither its event nor the stored answer holds a state", async () => {
  const { workspace, hosted, list, linking } = await teamWithGitHub();
  const { pool, admin } = workspace;
  const task = await linking({ [privateOne]: "open" });
  const headers = { "idempotency-key": "rename" };
  const rename = async () =>
    written(
      await patchTask(workspace, admin, task.id, { title: "Export" }, headers),
    ).task;

  expect((await rename()).pullRequestState).toBe("open");
  for (const action of ["archive", "restore"] as const) {
    const sent = await taskAction(workspace, admin, task.id, action);
    expect(sent.body).toMatchObject({ pullRequestState: "open" });
  }
  const another = await newTask(workspace, admin, {
    projectId: task.projectId,
    title: "Announce the export",
    pullRequests: [{ url: privateOne }],
  });
  expect(another.pullRequestState).toBe("open");

  hosted.repositories.splice(0, 1);
  await list();
  expect(await rename()).toMatchObject({
    title: "Export",
    pullRequestState: null,
  });
  const { rows } = await pool.query(
    "SELECT response_body::text AS body FROM idempotency_key",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].body).not.toContain("pullRequestState");
  const events = await eventsOf(workspace, task.id);
  expect(events.map(({ type }) => type)).toEqual([
    "task.created",
    "task.updated",
    "task.archived",
    "task.restored",
  ]);
  expect(JSON.stringify(events)).not.toContain("pullRequestState");
});
