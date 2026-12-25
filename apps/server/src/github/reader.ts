import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  claimPullRequest,
  noDetails,
  type ReadValues,
  storeRead,
} from "../db/pull-requests.ts";
import { queryFailure } from "../db/query-failure.ts";
import { systemActor } from "../events/log.ts";
import type { AppDependencies } from "../http/app.ts";
import { openedOrNull } from "../secret-box.ts";
import type { GitHubAnswer } from "./client.ts";
import { rsaKeyOf } from "./token.ts";

const pageSize = 100;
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
  user: z.object({ id: z.number().int() }).nullable(),
  state: z.string(),
  author_association: z.string(),
});

const Reviews = z.array(Review).transform((reviews): ReadValues => {
  const newest = new Map<number, string>();
  for (const { user, state, author_association: by } of reviews) {
    if (user && decides.test(state) && counted.test(by)) {
      newest.set(user.id, state);
    }
  }
  const decisions = reviews.length < pageSize ? [...newest.values()] : [];
  const approved = decisions.includes("APPROVED") ? "approved" : "none";
  const changes = decisions.includes("CHANGES_REQUESTED");
  return { reviewDecision: changes ? "changesRequested" : approved };
});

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

type ReaderDependencies = Pick<
  AppDependencies,
  "db" | "secretKey" | "github" | "listRepositories"
>;

export async function readDuePullRequest(
  dependencies: ReaderDependencies,
): Promise<boolean> {
  const { db, secretKey, listRepositories } = dependencies;
  const claimed = await claimPullRequest(db, dependencies.github);
  if (!claimed) return false;
  const { clientId, installationId, repository, row } = claimed;
  const privateKey = rsaKeyOf(openedOrNull(secretKey, claimed.privateKey));
  if (!privateKey) return false;
  const github = dependencies.github.as({ clientId, privateKey });
  const { githubId: repositoryId, owner, name } = repository;
  const auth = { kind: "repository", installationId, repositoryId } as const;
  const etags: Record<string, string> = {};
  const refused: GitHubAnswer[] = [];
  const ask = async <Schema extends z.ZodType>(at: string, schema: Schema) => {
    if (refused.length > 0) return null;
    const etag = row.etags[at] ?? null;
    const path = `/repos/${owner}/${name}${at}`;
    const answer = await github(auth, { path, etag });
    etags[at] = (answer.kind === "answered" ? answer.etag : etag) ?? "";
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
  const reviews = await ask(`${pulls}/reviews${pages}`, Reviews);
  const runs = await ask(`${commit}/check-runs${pages}`, CheckRuns);
  const status = await ask(`${commit}/status`, Status);
  const failed = refused.length > 0 && !missing;
  const read = missing
    ? noDetails
    : { ...pull, ...reviews, ...runs, ...status, etags };
  const { state = row.state, closedAt = row.closedAt } = read;
  const closed = closedAt?.getTime() ?? Date.now();
  const over = state === "merged" || closed < Date.now() - closedReadMs;
  const usual = failed || state === "open";
  const wait = usual ? "5 minutes" : over ? null : "1 day";
  const by = await systemActor(db);
  return storeRead(db, row, failed ? null : read, wait, by);
}

export function startReader(dependencies: ReaderDependencies) {
  const stopped = new AbortController();
  const loop = (async () => {
    for (let listAt = 0; !stopped.signal.aborted; ) {
      try {
        if (Date.now() >= listAt) {
          listAt = Date.now() + listAgainMs;
          const listed = await dependencies.listRepositories();
          if (listed) listAt += listEveryMs - listAgainMs;
        }
        if (await readDuePullRequest(dependencies)) continue;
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
