import { type Event, page, type Task, TaskDetail } from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { pullsRead } from "../src/db/github.ts";
import { githubLink } from "../src/github/client.ts";
import { linkNamedTasks, startReader } from "../src/github/reader.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import {
  type Credentials,
  loopbackAllowed,
  secretKey,
  send,
} from "./client.ts";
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
  eventsAfter,
  lastSeq,
  newTask,
  patchTask,
  person,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

type Pull = {
  number: number;
  branch: string;
  title: string;
  body: string | null;
  author: "User" | "Bot";
  headRepository: number | null;
  updatedAt: number;
};

const listPath = /^\/repos\/acme\/([^/]+)\/pulls\?(.*)$/;
const address = (number = 7, name = "web") =>
  `https://github.com/acme/${name}/pull/${number}`;

async function linker() {
  const workspace = await setUpWorkspace();
  const hosted = await startGitHubWithApp();
  hosted.repositories = hosted.repositories.slice(0, 1);
  await storeGitHubApp(workspace, hosted.pem);
  const pulls = new Map<number, Pull>();
  const asked: string[] = [];
  const unchanged: string[] = [];
  let status = 200;
  const others = hosted.github.answer;
  hosted.github.answer = (request) => {
    const [, name, query] = listPath.exec(request.path) ?? [];
    if (!name) return others(request);
    asked.push(request.path);
    if (status !== 200) return { status, body: {} };
    const repository = hosted.repositories.find(
      (listed) => listed.name.toLowerCase() === name,
    );
    if (!repository) return { status: 404, body: {} };
    const at = new URLSearchParams(query);
    const size = Number(at.get("per_page"));
    const from = (Number(at.get("page")) - 1) * size;
    const body = [...pulls.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(from, from + size)
      .map((pull) => ({
        number: pull.number,
        title: pull.title,
        body: pull.body,
        updated_at: new Date(pull.updatedAt).toISOString(),
        user: { type: pull.author },
        head: {
          ref: pull.branch,
          repo: pull.headRepository && { id: pull.headRepository },
        },
        base: { repo: { id: repository.id } },
      }));
    const etag = `"${JSON.stringify(body).length}-${body[0]?.updated_at}"`;
    if (request.headers["if-none-match"] === etag) {
      unchanged.push(request.path);
      return { status: 304, headers: { etag } };
    }
    return { status: 200, headers: { etag }, body };
  };
  const access = {
    db: database(workspace.pool),
    secretKey,
    github: githubLink(loopbackAllowed, { apiUrl: hosted.github.url }),
  };
  const reader = {
    ...access,
    listRepositories: repositoryLister({ ...access, now: () => new Date() }),
    publicUrl: new URL("https://resolay.example"),
  };
  await reader.listRepositories();
  const team = await createProject(workspace, workspace.admin, "ENG");
  let clock = Date.now() + 60_000;
  const read = async () => {
    await workspace.pool.query(
      "UPDATE github_repository SET pulls_due_at = now()",
    );
    return linkNamedTasks(reader);
  };
  const push = (changes: Partial<Pull> = {}) => {
    const number = changes.number ?? 7;
    clock += 1000;
    pulls.set(number, {
      number,
      branch: "work",
      title: "Export",
      body: null,
      author: "User",
      headRepository: 42,
      ...pulls.get(number),
      updatedAt: clock,
      ...changes,
    });
  };
  const linksOf = async (task: Task, as: Credentials = workspace.admin) => {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.id}?include=pullRequests`,
      { as },
    );
    expect(sent.status, sent.text).toBe(200);
    return TaskDetail.parse(sent.body).pullRequests ?? [];
  };
  return {
    workspace,
    hosted,
    reader,
    team,
    asked,
    unchanged,
    read,
    push,
    linksOf,
    answerWith: (next: number) => {
      status = next;
    },
    opened: async (changes: Partial<Pull>) => {
      push(changes);
      expect(await read()).toBe(true);
    },
    task: (projectId = team.id) =>
      newTask(workspace, workspace.admin, { projectId, title: "Export" }),
    unlink: async (task: Task, url = address()) =>
      written(
        await patchTask(workspace, workspace.admin, task.id, {
          removePullRequests: [url],
        }),
      ),
    urlsOf: async (task: Task) => (await linksOf(task)).map(({ url }) => url),
    relist: async () => {
      await ageList(workspace);
      await reader.listRepositories();
    },
  };
}

test("a pull request that names a task in its branch is linked by the system, with one history entry and one event, and reading it again changes nothing", async () => {
  const { workspace, task, opened, linksOf, read, push } = await linker();
  const named = await task();
  const seq = await lastSeq(workspace);

  await opened({ branch: `ada/${named.identifier.toLowerCase()}-export` });

  const [link] = await linksOf(named);
  expect(link).toMatchObject({
    url: address(),
    title: null,
    automatic: true,
    kind: "closes",
  });
  const events = await eventsAfter(
    workspace,
    seq,
    "task.updated,task.assigned,task.delegated",
  );
  expect(events.map(({ type, actor }) => [type, actor.kind])).toEqual([
    ["task.updated", "system"],
  ]);
  expect((events[0] as Event).data).toMatchObject({
    pullRequests: [{ url: address(), title: null }],
  });

  push();
  expect(await read()).toBe(true);
  expect(await linksOf(named)).toEqual([link]);
  expect(await lastSeq(workspace)).toBe(seq + 1);
});

test("each word gives the link its kind, a link that someone added answers closes, and a new title changes no link", async () => {
  const { workspace, task, opened, linksOf } = await linker();
  const [closed, part, related, byHand] = [
    await task(),
    await task(),
    await task(),
    await task(),
  ];
  await patchTask(workspace, workspace.admin, byHand.id, {
    pullRequests: [{ url: address() }],
  });
  await opened({
    title: `${closed.identifier}: export`,
    body: `Part of ${part.identifier}\nRelated to ${related.identifier}\nFixes ${byHand.identifier}`,
  });
  const shown = async () =>
    Promise.all(
      [closed, part, related, byHand].map(async (each) =>
        (await linksOf(each)).map(({ automatic, kind }) => [automatic, kind]),
      ),
    );
  const expected = [
    [[true, "closes"]],
    [[true, "contributes"]],
    [[true, "relates"]],
    [[false, "closes"]],
  ];
  expect(await shown()).toEqual(expected);

  await opened({ title: "Another title", body: `Fixes ${part.identifier}` });
  expect(await shown()).toEqual(expected);
});

test.each([
  ["a fork", { headRepository: 99 }],
  ["a deleted fork", { headRepository: null }],
])("a pull request from %s links nothing", async (_, from) => {
  const { task, opened, urlsOf } = await linker();
  const named = await task();
  await opened({ title: named.identifier, ...from });
  expect(await urlsOf(named)).toEqual([]);
  await opened({ title: named.identifier, headRepository: 42 });
  expect(await urlsOf(named)).toEqual([address()]);
});

test("the description of a bot is not read, and its title is", async () => {
  const { task, opened, urlsOf } = await linker();
  const [inTitle, inBody] = [await task(), await task()];
  await opened({
    author: "Bot",
    title: inTitle.identifier,
    body: `Fixes ${inBody.identifier}`,
  });
  expect(await urlsOf(inTitle)).toEqual([address()]);
  expect(await urlsOf(inBody)).toEqual([]);
});

test("the earlier ID of a moved task and an earlier key of its Team name the task, also twice in one title", async () => {
  const { workspace, task, opened, linksOf } = await linker();
  const other = await createProject(workspace, workspace.admin, "OPS");
  const [moved, renamed] = [await task(), await task(other.id)];
  written(
    await patchTask(workspace, workspace.admin, moved.id, {
      projectId: other.id,
    }),
  );
  const changed = await send(workspace.app, "PATCH", "/api/v1/projects/OPS", {
    as: workspace.admin,
    body: { key: "RUN" },
  });
  expect(changed.status, changed.text).toBe(200);
  await opened({
    title: `Part of ${moved.identifier}`,
    body: `Relates to RUN-2 and fixes ${renamed.identifier}`,
  });
  expect(await linksOf(moved)).toMatchObject([{ kind: "contributes" }]);
  expect(await linksOf(renamed)).toMatchObject([{ kind: "closes" }]);
});

test("a closed task is linked, an archived task and a task with 20 links are not", async () => {
  const { workspace, task, opened, urlsOf } = await linker();
  const [closed, archived, full] = [await task(), await task(), await task()];
  const { rows } = await workspace.pool.query(
    "SELECT id FROM status WHERE project_id = $1 AND type = 'completed' LIMIT 1",
    [closed.projectId],
  );
  written(
    await patchTask(workspace, workspace.admin, closed.id, {
      statusId: rows[0].id,
    }),
  );
  const put = await taskAction(
    workspace,
    workspace.admin,
    archived.id,
    "archive",
  );
  expect(put.status, put.text).toBe(200);
  const others = Array.from({ length: 20 }, (_, at) => address(100 + at));
  written(
    await patchTask(workspace, workspace.admin, full.id, {
      pullRequests: others.map((url) => ({ url })),
    }),
  );
  await opened({
    title: [archived, full, closed].map((each) => each.identifier).join(" "),
  });
  expect(await urlsOf(closed)).toEqual([address()]);
  expect(await urlsOf(archived)).toEqual([]);
  expect(await urlsOf(full)).toEqual(others.toSorted());
});

test("the first 10 tasks that exist are linked, and names of no task do not count", async () => {
  const { task, opened, urlsOf, push, read } = await linker();
  const tasks: Task[] = [];
  for (let at = 0; at < 11; at += 1) tasks.push(await task());
  const title = `UTF-8 ${tasks.map((each) => each.identifier).join(" ")}`;
  await opened({ title });
  push({ title });
  await read();
  const counts = await Promise.all(
    tasks.map(async (each) => (await urlsOf(each)).length),
  );
  expect(counts).toEqual([...Array(10).fill(1), 0]);
});

test("a pull request gets at most 10 automatic links over several changes of its text, and links that someone added do not count", async () => {
  const { workspace, task, opened, urlsOf } = await linker();
  const tasks: Task[] = [];
  for (let at = 0; at < 13; at += 1) tasks.push(await task());
  const [byHand, ...others] = tasks;
  written(
    await patchTask(workspace, workspace.admin, (byHand as Task).id, {
      pullRequests: [{ url: address() }],
    }),
  );
  const title = (from: number, to?: number) =>
    others
      .slice(from, to)
      .map((each) => each.identifier)
      .join(" ");
  const linked = async () =>
    (await Promise.all(others.map(urlsOf))).map((urls) => urls.length);
  await opened({ title: title(0, 6) });
  await opened({ title: title(6) });
  expect(await linked()).toEqual([...Array(10).fill(1), 0, 0]);
  await opened({ title: `skip ${title(0, 1)}. ${title(10)}` });
  expect(await linked()).toEqual([0, ...Array(10).fill(1), 0]);
});

test("the first 100 names of a pull request are looked up, and a description of thousands of names stops no later change", async () => {
  const { task, push, opened, urlsOf } = await linker();
  const [near, far, later] = [await task(), await task(), await task()];
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const names = letters.flatMap((one) =>
    letters.flatMap((two) =>
      Array.from({ length: 17 }, (_, at) => `${one}${two}-${at + 1}`),
    ),
  );
  names.splice(99, 0, near.identifier, far.identifier);
  push({ number: 8, title: later.identifier });
  const [first, others] = [names.slice(0, 120), names.slice(120)];
  await opened({ body: `Fixes ${first.join(",")}\n\n${others.join(",")}` });
  expect(await urlsOf(near)).toEqual([address()]);
  expect(await urlsOf(far)).toEqual([]);
  expect(await urlsOf(later)).toEqual([address(8)]);
});

test("a pass that ends after a later one keeps the time up to which the later one read", async () => {
  const { workspace, reader, push, read } = await linker();
  const stored = async () => {
    const { rows } = await workspace.pool.query(
      "SELECT pulls_read_until AS until, pulls_etag AS etag FROM github_repository",
    );
    return rows[0];
  };
  push();
  await read();
  const { until, etag } = await stored();
  await pullsRead(reader.db, 42, new Date(until.getTime() - 1), "earlier");
  expect(await stored()).toEqual({ until, etag });
  await workspace.pool.query(
    "UPDATE github_repository SET pulls_read_until = pulls_read_until + interval '0.9 milliseconds'",
  );
  await pullsRead(reader.db, 42, until, "same");
  expect(await stored()).toEqual({ until, etag: "same" });
});

test("skip removes an automatic link, which comes back when the word is gone, and leaves a link that someone added", async () => {
  const { workspace, task, opened, urlsOf } = await linker();
  const [automatic, byHand] = [await task(), await task()];
  written(
    await patchTask(workspace, workspace.admin, byHand.id, {
      pullRequests: [{ url: address() }],
    }),
  );
  const title = automatic.identifier;
  await opened({ title });
  await opened({ body: `skip ${title}, ${byHand.identifier}` });
  expect(await urlsOf(automatic)).toEqual([]);
  expect(await urlsOf(byHand)).toEqual([address()]);
  await opened({ body: "" });
  expect(await urlsOf(automatic)).toEqual([address()]);
});

test("a link that a person removed comes back only when someone adds it, also after the repository has a new name and another one took the old name", async () => {
  const { workspace, hosted, task, opened, unlink, urlsOf, relist, linksOf } =
    await linker();
  const named = await task();
  await opened({ title: named.identifier });
  await unlink(named);
  await opened({ title: `${named.identifier} again` });
  expect(await urlsOf(named)).toEqual([]);

  hosted.repositories = [
    { id: 42, name: "site", private: true, owner: { login: "Acme" } },
    { id: 50, name: "web", private: true, owner: { login: "Acme" } },
  ];
  await relist();
  await workspace.pool.query(
    "DELETE FROM github_repository WHERE github_id = 50",
  );
  await opened({ title: `${named.identifier} renamed` });
  expect(await urlsOf(named)).toEqual([]);

  const other = await task();
  await opened({ title: `${named.identifier} ${other.identifier}` });
  expect(await urlsOf(other)).toEqual([address(7, "site")]);

  written(
    await patchTask(workspace, workspace.admin, named.id, {
      pullRequests: [{ url: address(7, "site") }],
    }),
  );
  await opened({ title: `${named.identifier} by hand` });
  expect(await linksOf(named)).toMatchObject([{ automatic: false }]);
});

test("a link that was removed while the app could not read the repository stays away when the repository is back", async () => {
  const { hosted, task, opened, unlink, urlsOf, relist } = await linker();
  const named = await task();
  await opened({ title: named.identifier });
  const { repositories } = hosted;
  hosted.repositories = [];
  await relist();
  await unlink(named);
  hosted.repositories = repositories;
  await relist();
  await opened({ title: `${named.identifier} again` });
  expect(await urlsOf(named)).toEqual([]);
});

test("a renamed repository gives a linked task no second link", async () => {
  const { hosted, task, opened, urlsOf, relist } = await linker();
  const named = await task();
  await opened({ title: named.identifier });
  hosted.repositories = [
    { id: 42, name: "site", private: true, owner: { login: "Acme" } },
  ];
  await relist();
  await opened({ title: `${named.identifier} again` });
  expect(await urlsOf(named)).toEqual([address()]);
});

test("a removal that commits while the reader waits for the task keeps the link away", async () => {
  const { workspace, task, push, read, urlsOf } = await linker();
  const named = await task();
  push({ title: named.identifier });
  const held = await heldTransaction(workspace);
  await held.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [named.id]);
  const reading = read();
  settledBeforeTeardown(reading);
  await untilWaitingOnALock(workspace, { waiters: [reading] });
  await held.query(
    "INSERT INTO pull_request (owner, name, number, github_repository_id) VALUES ('acme', 'old', 7, 42)",
  );
  await held.query(
    "INSERT INTO removed_pull_request SELECT $1, id, 42 FROM pull_request WHERE name = 'old'",
    [named.id],
  );
  await held.end("COMMIT");
  await reading;
  expect(await urlsOf(named)).toEqual([]);
});

test("a task of a private Team is linked, and only who can read it sees the link", async () => {
  const { workspace, team, task, opened, linksOf } = await linker();
  const member = await person(workspace, "mika");
  const outsider = await person(workspace, "omar");
  await setMember(workspace, team.key, member.id);
  const named = await task();
  const open = await createProject(workspace, workspace.admin, "OPS");
  await setMember(workspace, open.key, outsider.id);
  const visible = await task(open.id);
  await opened({ title: `${named.identifier} ${visible.identifier}` });
  expect(await linksOf(named, member.credentials)).toHaveLength(1);
  const hidden = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${named.id}?include=pullRequests`,
    { as: outsider.credentials },
  );
  expect(hidden.status).toBe(404);
  const listed = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks?pullRequest=${encodeURIComponent(address())}`,
    { as: outsider.credentials },
  );
  expect(
    page(TaskDetail)
      .parse(listed.body)
      .data.map(({ id }) => id),
  ).toEqual([visible.id]);
});

test("changes before the repository came into the list link nothing, and every later page is read once", async () => {
  const { task, push, read, urlsOf, asked, unchanged } = await linker();
  const [old, first, last] = [await task(), await task(), await task()];
  push({ number: 1, title: old.identifier, updatedAt: Date.now() - 3_600_000 });
  push({ number: 2, title: last.identifier });
  for (let number = 3; number <= 12; number += 1) push({ number });
  push({ number: 13, title: first.identifier });
  await read();
  expect(await urlsOf(old)).toEqual([]);
  expect(await urlsOf(last)).toEqual([address(2)]);
  expect(await urlsOf(first)).toEqual([address(13)]);
  expect(asked).toHaveLength(2);

  await read();
  expect(unchanged).toEqual([asked[0]]);
  push({ number: 1, title: old.identifier });
  await read();
  expect(asked).toHaveLength(4);
  expect(await urlsOf(old)).toEqual([address(1)]);
});

test("a list that GitHub refuses is asked again later and loses no change", async () => {
  const { workspace, reader, task, push, read, urlsOf, answerWith } =
    await linker();
  const named = await task();
  push({ title: named.identifier });
  answerWith(502);
  await read();
  expect(await linkNamedTasks(reader)).toBe(false);
  const { rows } = await workspace.pool.query(
    "SELECT round(extract(epoch FROM pulls_due_at - now()) / 60)::int AS minutes FROM github_repository",
  );
  expect(rows).toEqual([{ minutes: 5 }]);
  answerWith(200);
  await read();
  expect(await urlsOf(named)).toEqual([address()]);
});

test("a repository that left the list, or a list that is older than 10 minutes, links nothing", async () => {
  const { workspace, reader, hosted, task, push, read, urlsOf, relist } =
    await linker();
  const named = await task();
  push({ title: named.identifier });
  await workspace.pool.query(
    "UPDATE github_app SET listed_at = now() - interval '11 minutes'",
  );
  expect(await read()).toBe(false);
  hosted.repositories = [];
  await relist();
  expect(await linkNamedTasks(reader)).toBe(false);
  expect(await urlsOf(named)).toEqual([]);
});

test("the started reader links a pull request without a row", async () => {
  const { reader, task, push, urlsOf } = await linker();
  const named = await task();
  push({ branch: named.identifier });
  const stop = startReader(reader);
  onTestFinished(stop);
  await vi.waitFor(async () =>
    expect(await urlsOf(named)).toEqual([address()]),
  );
});

test("a new list of repositories does not skip a change that was not read yet", async () => {
  const { task, push, read, urlsOf, relist } = await linker();
  const named = await task();
  push({ title: named.identifier, updatedAt: Date.now() });
  await relist();
  await read();
  expect(await urlsOf(named)).toEqual([address()]);
});
