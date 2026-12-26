import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { pullsRead } from "../db/github.ts";
import {
  claimPullRequest,
  claimRepository,
  noDetails,
  type ReadValues,
  storeRead,
} from "../db/pull-requests.ts";
import { queryFailure } from "../db/query-failure.ts";
import { followName, tasksNamed } from "../db/tasks.ts";
import {
  type TaskNames,
  taskNamesIn,
} from "../domain/task-ids-in-pull-request.ts";
import { systemActor, transactWithEvents } from "../events/log.ts";
import type { AppDependencies } from "../http/app.ts";
import { openedOrNull } from "../secret-box.ts";
import type { GitHubAnswer, GitHubRequest } from "./client.ts";
import { rsaKeyOf } from "./token.ts";

const pageSize = 100;
const pullsPerPage = 10;
const pullPagesAtMost = 100;
const titleMaxLength = 256;
const closedReadMs = 30 * 24 * 60 * 60_000;
const listEveryMs = 5 * 60_000;
const listAgainMs = 60_000;
const pollMs = 2_000;
const decides = /^(APPROVED|CHANGES_REQUESTED|DISMISSED)$/;
const counted = /^(OWNER|MEMBER|COLLABORATOR)$/;
const failed =
  /^(failure|timed_out|cancelled|action_required|startup_failure)$/;

const Pull = z
  .object({
    title: z.string(),
    state: z.enum(["open", "closed"]),
    merged: z.boolean(),
    draft: z.boolean(),
    closed_at: z.iso.datetime().nullable(),
    head: z.object({ sha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
    base: z.object({ repo: z.object({ id: z.number().int() }) }),
    requested_reviewers: z.array(z.unknown()),
    requested_teams: z.array(z.unknown()),
  })
  .transform((pull) => ({
    githubRepositoryId: pull.base.repo.id,
    title: pull.title.slice(0, titleMaxLength),
    headSha: pull.head.sha,
    state: pull.merged ? ("merged" as const) : pull.state,
    draft: pull.draft,
    reviewRequested:
      pull.requested_reviewers.length + pull.requested_teams.length > 0,
    closedAt: pull.closed_at ? new Date(pull.closed_at) : null,
  }));

const Review = z.object({
  user: z
    .object({ id: z.number().int(), login: z.string().optional() })
    .nullable(),
  state: z.string(),
  author_association: z.string(),
});

const Reviews = z.array(Review);
const WritePermission = z.object({ permission: z.enum(["write", "admin"]) });

async function reviewValues(
  reviews: z.infer<typeof Reviews>,
  canWrite: (login: string) => Promise<boolean>,
): Promise<ReadValues> {
  if (reviews.length >= pageSize) return { reviewDecision: "none" };
  const allowed = new Map<number, Promise<boolean>>();
  const eligible = await Promise.all(
    reviews.map(async ({ user, state, author_association: by }) => {
      if (!user || !decides.test(state)) return null;
      if (counted.test(by)) return { user, state };
      if (!user.login) return null;
      const permission = allowed.get(user.id) ?? canWrite(user.login);
      allowed.set(user.id, permission);
      return (await permission) ? { user, state } : null;
    }),
  );
  const newest = new Map<number, string>();
  for (const review of eligible) {
    if (review) newest.set(review.user.id, review.state);
  }
  const decisions = [...newest.values()];
  const approved = decisions.includes("APPROVED") ? "approved" : "none";
  const changes = decisions.includes("CHANGES_REQUESTED");
  return { reviewDecision: changes ? "changesRequested" : approved };
}

const Run = z.object({ status: z.string(), conclusion: z.string().nullable() });

const CheckRuns = z
  .object({ check_runs: z.array(Run) })
  .transform(({ check_runs: runs }): ReadValues => {
    const passed = runs.some((run) => run.conclusion === "success");
    const running = runs.some((run) => run.status !== "completed");
    const pending = running ? "pending" : passed ? "passing" : "none";
    const fails = runs.some((run) => failed.test(run.conclusion ?? ""));
    const known = fails ? "failing" : pending;
    return { checkRuns: runs.length < pageSize ? known : "unknown" };
  });

const Status = z
  .object({ state: z.string(), total_count: z.number() })
  .transform(({ state, total_count }): ReadValues => {
    const unfinished = state === "pending" ? "pending" : "failing";
    const value = state === "success" ? "passing" : unfinished;
    return { commitStatus: total_count === 0 ? "none" : value };
  });

const Pulls = z.array(
  z.object({
    number: z.number().int(),
    title: z.string(),
    body: z.string().nullable(),
    updated_at: z.iso.datetime(),
    user: z.object({ type: z.string() }).nullable(),
    head: z.object({
      ref: z.string(),
      repo: z.object({ id: z.number().int() }).nullable(),
    }),
    base: z.object({ repo: z.object({ id: z.number().int() }) }),
  }),
);

type ReaderDependencies = Pick<
  AppDependencies,
  "db" | "secretKey" | "github" | "listRepositories"
>;
type LinkerDependencies = ReaderDependencies & { publicUrl: URL };

type Claimed = {
  repository: { githubId: number };
  clientId: string;
  privateKey: Buffer;
  installationId: number | null;
};

function askingFor(
  { secretKey, github }: ReaderDependencies,
  { repository, clientId, installationId, ...claimed }: Claimed,
) {
  const privateKey = rsaKeyOf(openedOrNull(secretKey, claimed.privateKey));
  if (!privateKey || installationId === null) return null;
  const { githubId: repositoryId } = repository;
  const auth = { kind: "repository", installationId, repositoryId } as const;
  const client = github.as({ clientId, privateKey });
  return (request: GitHubRequest) => client(auth, request);
}

export async function linkNamedTasks(
  dependencies: LinkerDependencies,
): Promise<boolean> {
  const { db, publicUrl } = dependencies;
  const claimed = await claimRepository(db, dependencies.github);
  const ask = claimed && askingFor(dependencies, claimed);
  if (!ask) return false;
  const { githubId: repositoryId, owner, name } = claimed.repository;
  let { pullsReadUntil: until, pullsEtag: etag } = claimed.repository;
  const since = until;
  const naming: { number: number; names: TaskNames }[] = [];
  for (let page = 1; page <= pullPagesAtMost; page += 1) {
    const path = `/repos/${owner}/${name}/pulls?state=all&sort=updated&direction=desc&per_page=${pullsPerPage}&page=${page}`;
    const answer = await ask({ path, etag: page === 1 ? etag : null });
    if (answer.kind !== "answered" || answer.status !== 200) return true;
    if (page === 1) etag = answer.etag;
    const changed = Pulls.parse(answer.body).filter(
      (pull) => new Date(pull.updated_at) >= since,
    );
    for (const {
      number,
      title,
      body,
      user,
      head,
      base,
      updated_at,
    } of changed) {
      const updatedAt = new Date(updated_at);
      if (updatedAt > until) until = updatedAt;
      if (head.repo?.id !== repositoryId || base.repo.id !== repositoryId) {
        continue;
      }
      const description = user && user.type !== "Bot" ? body : null;
      const texts = { branch: head.ref, title, description };
      naming.push({ number, names: taskNamesIn(texts, publicUrl) });
    }
    if (changed.length < pullsPerPage) break;
  }
  for (const { number, names } of naming) {
    const at = { repositoryId, number };
    for (const [taskId, kind] of await tasksNamed(db, at, names)) {
      await transactWithEvents(db, async (tx) => ({
        result: null,
        events: await followName(tx, at, taskId, kind),
      }));
    }
  }
  await pullsRead(db, repositoryId, until, etag);
  return true;
}

export async function readDuePullRequest(
  dependencies: ReaderDependencies,
): Promise<boolean> {
  const { db, listRepositories } = dependencies;
  const claimed = await claimPullRequest(db, dependencies.github);
  const github = claimed && askingFor(dependencies, claimed);
  if (!github) return false;
  const { repository, row } = claimed;
  const { githubId: repositoryId, owner, name } = repository;
  const etags: Record<string, string> = {};
  const refused: GitHubAnswer[] = [];
  const ask = async <Schema extends z.ZodType>(
    at: string,
    schema: Schema,
    key = at,
  ) => {
    if (refused.length > 0) return null;
    const etag = row.etags[key] ?? null;
    const path = `/repos/${owner}/${name}${at}`;
    const answer = await github({ path, etag });
    etags[key] = (answer.kind === "answered" ? answer.etag : etag) ?? "";
    if (answer.kind === "unchanged") return null;
    const ok = answer.kind === "answered" && answer.status === 200;
    const parsed = schema.safeParse(ok ? answer.body : null);
    if (!parsed.success) refused.push(answer);
    return parsed.success ? parsed.data : null;
  };
  const pulls = `/pulls/${row.number}`;
  const here = Pull.refine((at) => at.githubRepositoryId === repositoryId);
  const pull = await ask(pulls, here);
  const [first] = refused;
  const code = first?.kind === "answered" ? first.status : 0;
  const missing = code === 403 || code === 404;
  if (first?.kind === "redirected" || code === 200) await listRepositories();
  const commit = `/commits/${pull?.headSha ?? row.headSha}`;
  const pages = `?per_page=${pageSize}`;
  const reviewKey = "reviewDecision";
  const reviews = await ask(`${pulls}/reviews${pages}`, Reviews, reviewKey);
  const runs = await ask(`${commit}/check-runs${pages}`, CheckRuns);
  const status = await ask(`${commit}/status`, Status);
  const failed = refused.length > 0 && !missing;
  const review =
    reviews && !failed
      ? await reviewValues(reviews, async (login) => {
          delete etags[reviewKey];
          const path = `/repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`;
          const answer = await github({ path });
          return (
            answer.kind === "answered" &&
            answer.status === 200 &&
            WritePermission.safeParse(answer.body).success
          );
        })
      : null;
  const read = missing
    ? noDetails
    : { ...pull, ...review, ...runs, ...status, etags };
  const { state = row.state, closedAt = row.closedAt } = read;
  const closed = closedAt?.getTime() ?? Date.now();
  const over = state === "merged" || closed < Date.now() - closedReadMs;
  const usual = failed || state === "open";
  const wait = usual ? "5 minutes" : over ? null : "1 day";
  const by = await systemActor(db);
  return storeRead(db, row, failed ? null : read, wait, by);
}

export function startReader(dependencies: LinkerDependencies) {
  const stopped = new AbortController();
  const loop = (async () => {
    for (let listAt = 0; !stopped.signal.aborted; ) {
      try {
        if (Date.now() >= listAt) {
          listAt = Date.now() + listAgainMs;
          const listed = await dependencies.listRepositories();
          if (listed) listAt += listEveryMs - listAgainMs;
        }
        const linked = await linkNamedTasks(dependencies);
        if ((await readDuePullRequest(dependencies)) || linked) continue;
      } catch (error) {
        const failure = queryFailure(error) ?? error;
        process.stderr.write(`github reader: ${failure}\n`);
      }
      await sleep(pollMs, null, { signal: stopped.signal }).catch(() => {});
    }
  })();
  return async () => {
    stopped.abort();
    await loop;
  };
}
