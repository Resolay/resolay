import { readFileSync } from "node:fs";
import {
  type Event,
  Project,
  type PullRequestStatuses,
  type StatusId,
  type Task,
  type TaskChange,
} from "@resolay/schema";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import {
  claimPullRequest,
  type ReadValues,
  storeRead,
} from "../src/db/pull-requests.ts";
import { followName } from "../src/db/tasks.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { systemActor, transactWithEvents } from "../src/events/log.ts";
import { githubLink } from "../src/github/client.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import { loopbackAllowed, secretKey, send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  ageList,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  act,
  eventsAfter,
  inboxOf,
  lastSeq,
  newTask,
  patchTask,
  person,
  projectStatuses,
  readTask,
  taskAction,
  written,
} from "./task-fixtures.ts";
import { raceDeletion } from "./team-deletion-race.ts";

vi.setConfig({ testTimeout: 30_000 });

const address = (number: number, name = "web") =>
  `https://github.com/acme/${name}/pull/${number}`;
const open: ReadValues = {
  state: "open",
  draft: false,
  reviewRequested: false,
  reviewDecision: "none",
  checkRuns: "none",
  commitStatus: "none",
  closedAt: null,
};
const draft: ReadValues = { ...open, draft: true };
const review: ReadValues = { ...open, reviewRequested: true };
const mergedAt = (closedAt: Date): ReadValues => ({
  ...open,
  state: "merged",
  closedAt,
});
const later = () => new Date(Date.now() + 60_000);
const merged = () => mergedAt(later());
const closed = (): ReadValues => ({ ...merged(), state: "closed" });

async function team() {
  const workspace = await setUpWorkspace();
  const hosted = await startGitHubWithApp();
  hosted.repositories = [42, 43].map((id) => ({
    id,
    name: id === 42 ? "web" : "api",
    private: true,
    owner: { login: "Acme" },
  }));
  await storeGitHubApp(workspace, hosted.pem);
  const db = database(workspace.pool);
  const github = githubLink(loopbackAllowed, { apiUrl: hosted.github.url });
  const listRepositories = repositoryLister({
    db,
    secretKey,
    github,
    now: () => new Date(),
  });
  await listRepositories();
  const project = await createProject(workspace, workspace.admin, "ENG");
  const statuses = await projectStatuses(workspace, "ENG");
  const named = (name: string, of = statuses) =>
    of.find((status) => status.name === name)?.id as StatusId;
  const claim = async (number: number, name = "web") => {
    await workspace.pool.query(
      "UPDATE pull_request SET claimed_until = NULL, next_read_at = CASE WHEN number = $1 AND name = $2 THEN now() END",
      [number, name],
    );
    const claimed = await claimPullRequest(db, github);
    return Object(claimed).row as NonNullable<typeof claimed>["row"];
  };
  const by = await systemActor(db);
  const write = async (ref: Task, change: Parameters<typeof patchTask>[3]) =>
    written(await patchTask(workspace, workspace.admin, ref.id, change)).task;
  return {
    workspace,
    hosted,
    project,
    named,
    claim,
    write,
    store: async (
      row: Awaited<ReturnType<typeof claim>>,
      values: ReadValues | null,
    ) => storeRead(db, row, values, null, by),
    read: async (number: number, values: ReadValues | null, name = "web") =>
      storeRead(db, await claim(number, name), values, null, by),
    task: (
      status = "Todo",
      pullRequests = [address(1)],
      projectId = project.id,
    ) =>
      newTask(workspace, workspace.admin, {
        projectId,
        title: "Export",
        statusId: named(status),
        pullRequests: pullRequests.map((url) => ({ url })),
      }),
    link: (task: Task, number: number, kind: "closes" | "contributes") =>
      transactWithEvents(db, async (tx) => ({
        result: null,
        events: await followName(
          tx,
          { repositoryId: 42, number },
          task.id,
          kind,
        ),
      })),
    choose: async (pullRequestStatuses: Partial<PullRequestStatuses>) =>
      send(workspace.app, "PATCH", "/api/v1/projects/ENG", {
        as: workspace.admin,
        body: { pullRequestStatuses },
      }),
    list: async () => {
      await ageList(workspace);
      await listRepositories();
    },
    statusOf: async (task: Task) => {
      const { statusId } = await readTask(workspace, workspace.admin, task.id);
      return statuses.find(({ id }) => id === statusId)?.name;
    },
  };
}

test("by default an open pull request starts its task and the merge completes it, a draft changes nothing, and the server writes one entry that names the pull request", async () => {
  const { workspace, task, read, statusOf, named } = await team();
  const one = await task();
  await read(1, draft);
  expect(await statusOf(one)).toBe("Todo");
  const seq = await lastSeq(workspace);
  await read(1, open);
  expect(await statusOf(one)).toBe("In Progress");
  await read(1, open);

  const events = await eventsAfter(workspace, seq, "task.updated");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    actor: { kind: "system" },
    data: { previous: { statusId: named("Todo") } },
  } satisfies Partial<Record<keyof Event, unknown>>);
  const { rows } = await workspace.pool.query(
    "SELECT changes FROM task_change WHERE task_id = $1 AND changes ? 'statusId' ORDER BY created_at DESC LIMIT 1",
    [one.id],
  );
  expect(rows[0].changes).toEqual({
    statusId: { from: named("Todo"), to: named("In Progress") },
    pullRequest: { from: address(1), to: address(1), stage: "opened" },
  });

  await read(1, merged());
  expect(await statusOf(one)).toBe("Done");

  const history = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${one.id}/timeline`,
    { as: workspace.admin },
  );
  const changes = Object(history.body)
    .data.map(Object)
    .map(({ change }: { change: TaskChange }) => [
      change.byServer,
      change.changes.pullRequest?.stage,
    ]);
  expect(changes).toContainEqual([true, "merged"]);
  expect(changes).toContainEqual([undefined, undefined]);
});

test("each stage uses the status that the team chose, a stage without one uses the stage before it, and a merge without one changes nothing", async () => {
  const { workspace, task, read, statusOf, named, choose } = await team();
  const added = await send(
    workspace.app,
    "POST",
    "/api/v1/projects/ENG/statuses",
    {
      as: workspace.admin,
      body: {
        name: "In Review",
        type: "started",
        color: "#5e6ad2",
        position: 3,
      },
    },
  );
  expect(added.status, added.text).toBe(201);
  const inReview = Object(added.body).id as StatusId;
  const chosen = await choose({ draft: named("Todo"), review: inReview });
  expect(Project.parse(chosen.body).pullRequestStatuses).toEqual({
    draft: named("Todo"),
    opened: named("In Progress"),
    review: inReview,
    merged: named("Done"),
  });
  const staged = await task("Backlog");
  await read(1, draft);
  expect(await statusOf(staged)).toBe("Todo");
  await read(1, open);
  expect(await statusOf(staged)).toBe("In Progress");
  await read(1, review);
  const shown = await readTask(workspace, workspace.admin, staged.id);
  expect(shown.statusId).toBe(inReview);

  await choose({ opened: null, review: null, merged: null });
  const second = await task("Backlog", [address(2)]);
  await read(2, review);
  expect(await statusOf(second)).toBe("Todo");
  await read(2, merged());
  expect(await statusOf(second)).toBe("Todo");
});

test("a status of another team is refused, a member cannot choose, and a deleted status leaves the default", async () => {
  const { workspace, choose, named } = await team();
  await createProject(workspace, workspace.admin, "OPS");
  const theirs = await projectStatuses(workspace, "OPS");
  const refused = await choose({ merged: theirs[0]?.id as StatusId });
  expect([refused.status, Object(refused.body).type]).toEqual([
    422,
    expect.stringContaining("status-not-in-project"),
  ]);
  const mika = await person(workspace, "mika");
  await setMember(workspace, "ENG", mika.id);
  const body = { pullRequestStatuses: { merged: null } };
  const forbidden = await send(workspace.app, "PATCH", "/api/v1/teams/ENG", {
    as: mika.credentials,
    body,
  });
  expect(forbidden.status).toBe(403);

  const added = await send(
    workspace.app,
    "POST",
    "/api/v1/projects/ENG/statuses",
    {
      as: workspace.admin,
      body: { name: "Shipped", type: "completed", color: "#5e6ad2" },
    },
  );
  const shipped = Object(added.body).id as StatusId;
  const chosen = await choose({ merged: shipped });
  expect(Object(chosen.body).pullRequestStatuses.merged).toBe(shipped);
  const removed = await send(
    workspace.app,
    "DELETE",
    `/api/v1/statuses/${shipped}?moveTo=${named("Done")}`,
    { as: workspace.admin },
  );
  expect(removed.status, removed.text).toBe(204);
  const listed = await send(workspace.app, "GET", "/api/v1/projects", {
    as: workspace.admin,
  });
  const engineering = Object(listed.body).data.find(
    ({ key }: Project) => key === "ENG",
  );
  expect(engineering.pullRequestStatuses).toEqual({
    draft: null,
    opened: named("In Progress"),
    review: null,
    merged: named("Done"),
  });
});

test("a status that a person set stays through later reads and a review, and the merge still completes the task", async () => {
  const { task, read, statusOf, write, named } = await team();
  const one = await task();
  await read(1, open);
  await write(one, { statusId: named("Todo") });
  await read(1, open);
  await read(1, { ...open, checkRuns: "failing" });
  await read(1, review);
  expect(await statusOf(one)).toBe("Todo");
  await read(1, merged());
  expect(await statusOf(one)).toBe("Done");
  await write(one, { statusId: named("In Progress") });
  await read(1, merged());
  expect(await statusOf(one)).toBe("In Progress");
});

test("a task never moves back, and a closed and an archived task do not move", async () => {
  const { workspace, task, read, statusOf, choose, named } = await team();
  await choose({ opened: named("Todo"), merged: named("Canceled") });
  const tasks = [
    await task("In Progress"),
    await task("Done"),
    await task("Backlog"),
  ];
  const put = await taskAction(
    workspace,
    workspace.admin,
    tasks[2]?.id ?? "",
    "archive",
  );
  expect(put.status, put.text).toBe(200);
  await read(1, open);
  const shown = () => Promise.all(tasks.map(statusOf));
  expect(await shown()).toEqual(["In Progress", "Done", "Backlog"]);
  await read(1, merged());
  expect(await shown()).toEqual(["Canceled", "Done", "Backlog"]);
});

test("a moved task follows the statuses of its new team", async () => {
  const { workspace, task, read, write } = await team();
  const other = await createProject(workspace, workspace.admin, "OPS");
  const theirs = await projectStatuses(workspace, "OPS");
  const one = await task();
  await read(1, open);
  await write(one, { projectId: other.id });
  await read(1, merged());
  const { statusId } = await readTask(workspace, workspace.admin, one.id);
  expect(statusId).toBe(theirs.find(({ name }) => name === "Done")?.id);
});

test("the task waits for the last closing pull request, whichever is read last, and one that was closed does not count", async () => {
  const { task, read, statusOf } = await team();
  const one = await task("Todo", [address(1), address(2), address(3)]);
  await read(1, merged());
  await read(2, null);
  await read(3, closed());
  expect(await statusOf(one)).toBe("Todo");
  await read(2, open);
  expect(await statusOf(one)).toBe("In Progress");
  await read(2, merged());
  expect(await statusOf(one)).toBe("Done");
});

test("an open pull request that contributes does not hold back the merge, and its own merge completes nothing", async () => {
  const { task, link, read, statusOf } = await team();
  const both = await task();
  const part = await task("Todo", []);
  await link(both, 2, "contributes");
  await link(part, 2, "contributes");
  await read(1, open);
  await read(2, open);
  expect(await statusOf(part)).toBe("In Progress");
  await read(1, merged());
  expect(await statusOf(both)).toBe("Done");
  await read(2, merged());
  expect(await statusOf(part)).toBe("In Progress");
});

test("a pull request that answers 404 does not hold the task back", async () => {
  const { task, read, statusOf } = await team();
  const one = await task("Todo", [address(1), address(2)]);
  await read(1, merged());
  expect(await statusOf(one)).toBe("Todo");
  await read(2, { state: null, draft: null, closedAt: null });
  expect(await statusOf(one)).toBe("Done");
});

test("a removed link and a repository that leaves the list let the merge of the others count", async () => {
  const { workspace, hosted, task, read, write, list, statusOf } = await team();
  const unlinked = await task("Todo", [address(1), address(2)]);
  const dropped = await task("Todo", [address(1), address(3, "api")]);
  await read(1, merged());
  await read(2, open);
  await read(3, open, "api");
  await workspace.pool.query("UPDATE pull_request SET next_read_at = NULL");
  await write(unlinked, { removePullRequests: [address(2)] });
  const { rows } = await workspace.pool.query(
    "SELECT number FROM pull_request WHERE next_read_at IS NOT NULL AND reads_wanted > reads_done ORDER BY number",
  );
  expect(rows).toEqual([{ number: 1 }]);
  await read(1, merged());
  expect(await statusOf(unlinked)).toBe("Done");

  expect(await statusOf(dropped)).toBe("In Progress");
  hosted.repositories = hosted.repositories.slice(0, 1);
  await list();
  expect(await statusOf(dropped)).toBe("Done");
});

test("a merge from before the connection, or from before someone added the link, moves nothing", async () => {
  const { workspace, task, link, read, statusOf } = await team();
  const byHand = await task();
  const automatic = await task("Todo", []);
  await link(automatic, 1, "closes");
  await workspace.pool.query(
    "UPDATE github_repository SET connected_at = now() - interval '1 hour'",
  );
  await read(1, mergedAt(new Date(Date.now() - 30 * 60_000)));
  expect(await statusOf(byHand)).toBe("Todo");
  expect(await statusOf(automatic)).toBe("Done");
  const old = await task("Todo", []);
  await link(old, 2, "closes");
  await read(2, mergedAt(new Date(Date.now() - 2 * 60 * 60_000)));
  expect(await statusOf(old)).toBe("Todo");
});

test("a link that was removed last lets the next one start again", async () => {
  const { task, read, write, statusOf, named } = await team();
  const one = await task();
  await read(1, merged());
  await write(one, {
    statusId: named("Todo"),
    removePullRequests: [address(1)],
  });
  await write(one, { pullRequests: [{ url: address(2) }] });
  await read(2, merged());
  expect(await statusOf(one)).toBe("Done");
});

test("a merge moves the 50 tasks of each team that were linked first", async () => {
  const { workspace, task, read, named } = await team();
  const other = await createProject(workspace, workspace.admin, "OPS");
  const theirs = await projectStatuses(workspace, "OPS");
  const tasks = [];
  for (let count = 0; count < 51; count += 1) tasks.push(await task());
  const elsewhere = await newTask(workspace, workspace.admin, {
    projectId: other.id,
    title: "Export",
    pullRequests: [{ url: address(1) }],
  });
  await read(1, merged());
  const { rows } = await workspace.pool.query(
    "SELECT id FROM task WHERE status_id = ANY($1)",
    [[named("Done"), named("Done", theirs)]],
  );
  expect(rows.map(({ id }) => id).sort()).toEqual(
    [...tasks.slice(0, 50), elsewhere].map(({ id }) => id).sort(),
  );
});

test("when only a link outside the list is left, the next pull request starts the task again, but not after an edit while the list is out of date", async () => {
  const { workspace, task, read, write, list, statusOf, named } = await team();
  const outside = "https://github.com/other/site/pull/9";
  const one = await task("Todo", [address(1), outside]);
  await read(1, open);
  await write(one, {
    statusId: named("Todo"),
    removePullRequests: [address(1)],
  });
  await write(one, { pullRequests: [{ url: address(2) }] });
  await read(2, open);
  expect(await statusOf(one)).toBe("In Progress");

  await write(one, { statusId: named("Todo") });
  await workspace.pool.query(
    "UPDATE github_app SET listed_at = now() - interval '11 minutes'",
  );
  await write(one, { removePullRequests: [outside] });
  await list();
  await read(2, open);
  expect(await statusOf(one)).toBe("Todo");
});

test("a removal waits for the task graph before it holds the task or the pull request", async () => {
  const { workspace, task, write } = await team();
  const one = await task();
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
  const removal = write(one, { removePullRequests: [address(1)] });
  settledBeforeTeardown(removal);
  await untilWaitingOnALock(workspace, {
    waiters: [removal],
    blockedBy: gate.pid,
  });
  await gate.query("SELECT FROM pull_request FOR UPDATE NOWAIT");
  await gate.query("SELECT FROM task FOR UPDATE NOWAIT");
  await gate.end("COMMIT");
  await removal;
});

test("two merges that are stored at once complete the task", async () => {
  const { workspace, task, read, claim, store, statusOf } = await team();
  const one = await task("Todo", [address(1), address(2)]);
  await read(1, open);
  await read(2, open);
  const first = await claim(1);
  await workspace.pool.query(
    "UPDATE pull_request SET next_read_at = now() WHERE number = 2",
  );
  const second = { ...(await claim(2)) };
  await workspace.pool.query(
    "UPDATE pull_request SET claimed_until = $1 WHERE number = 1",
    [first.claimedUntil],
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [one.id]);
  const storing = [store(first, merged()), store(second, merged())];
  for (const each of storing) settledBeforeTeardown(each);
  await untilWaitingOnALock(workspace, { waiters: storing, atLeast: 2 });
  await gate.end("COMMIT");
  expect(await Promise.all(storing)).toEqual([true, true]);
  expect(await statusOf(one)).toBe("Done");
});

test("the upgrade records the stage of each open pull request that the server has read, so the next read moves no task and the merge does", async () => {
  const { workspace, task, read, statusOf } = await team();
  const { pool } = workspace;
  const one = await task();
  const old = await task("Todo", [address(2)]);
  await read(1, review);
  await read(2, merged());
  await pool.query(
    "UPDATE task SET status_id = (SELECT id FROM status WHERE name = 'Todo' AND project_id = task.project_id)",
  );
  await pool.query(
    "DROP TABLE team_pull_request_status; ALTER TABLE task DROP COLUMN pull_request_stage; ALTER TABLE github_repository DROP COLUMN connected_at; DROP INDEX github_repository_owner_name",
  );
  const folder = new URL("../drizzle/", import.meta.url);
  const migration = new URL("0058_pull_request_statuses.sql", folder);
  await pool.query(readFileSync(migration, "utf8"));
  const { rows } = await pool.query(
    "SELECT pull_request_stage AS stage FROM task ORDER BY number",
  );
  expect(rows).toEqual([{ stage: "review" }, { stage: null }]);
  await read(1, review);
  await read(2, mergedAt(new Date(Date.now() - 60_000)));
  expect(await statusOf(one)).toBe("Todo");
  expect(await statusOf(old)).toBe("Todo");
  await read(1, merged());
  expect(await statusOf(one)).toBe("Done");
});

test("a notification names the status and the pull request that moved the task, keeps back the status of a team the reader left, and names neither for a person's change or a pruned event", async () => {
  const { workspace, project, task, read, write, named } = await team();
  const { admin, pool } = workspace;
  const bob = await person(workspace, "bob");
  const other = await createProject(workspace, admin, "OPS");
  for (const key of ["ENG", "OPS"]) await setMember(workspace, key, bob.id);
  const subscribed = async (one: Task) => {
    const path = `/api/v1/tasks/${one.id}/subscribers/${bob.id}`;
    await act(workspace, admin, "PUT", path);
    return one;
  };
  const merging = await subscribed(await task());
  const byHand = await subscribed(await task("Todo", []));
  await read(1, merged());
  await write(byHand, { statusId: named("Done") });
  const shown = async () => {
    await fanOut(database(pool));
    const items = await inboxOf(workspace, bob.credentials);
    return new Map(items.map((item) => [item.task.id, item]));
  };
  const pullRequest = {
    url: address(1),
    repository: "acme/web",
    number: 1,
  };

  const before = await shown();
  expect(before.get(merging.id)).toMatchObject({
    type: "taskStatusChanged",
    actor: null,
    status: { id: named("Done"), name: "Done", type: "completed" },
    pullRequest,
  });
  expect(before.get(byHand.id)).toMatchObject({
    type: "taskStatusChanged",
    status: null,
    pullRequest: null,
  });

  await write(merging, { projectId: other.id });
  expect((await shown()).get(merging.id)?.status?.name).toBe("Done");
  await act(
    workspace,
    admin,
    "DELETE",
    `/api/v1/projects/${project.key}/members/${bob.id}`,
  );
  const after = await shown();
  expect([...after.keys()]).toEqual([merging.id]);
  expect(after.get(merging.id)).toMatchObject({ status: null, pullRequest });

  await pool.query("DELETE FROM event WHERE task_id = $1", [merging.id]);
  expect((await shown()).get(merging.id)).toMatchObject({
    type: "taskStatusChanged",
    status: null,
    pullRequest: null,
  });
});

test("automatic links hold the task's team during deletion", async () => {
  const { workspace, project, task, link } = await team();
  const item = await task("Todo", []);
  await raceDeletion(
    workspace,
    project.id,
    () => link(item, 1, "closes"),
    (answer, deleted) => {
      expect(answer.seqs.length > 0).toBe(!deleted);
    },
  );
});

test("pull request events and automatic status changes hold the team during deletion", async () => {
  const { workspace, project, task, read, statusOf } = await team();
  const item = await task();
  await read(1, draft);
  const seq = await lastSeq(workspace);
  await raceDeletion(
    workspace,
    project.id,
    (deleted) => read(1, deleted ? open : { ...open, checkRuns: "failing" }),
    (stored) => {
      expect(stored).toBe(true);
    },
  );
  expect(
    await eventsAfter(workspace, seq, "pull_request.updated"),
  ).toHaveLength(1);
  expect(await statusOf(item)).toBe("In Progress");
  expect(await eventsAfter(workspace, seq, "task.updated")).toHaveLength(1);
});
