import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { z } from "zod";
import {
  findGitHubApp,
  noteDelivery,
  type StoredGitHubApp,
} from "../../db/github.ts";
import { type ReadHint, wantPulls, wantReads } from "../../db/pull-requests.ts";
import { jsonOf } from "../../github/client.ts";
import { isSigned } from "../../github/webhook-secrets.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, clientInfo } from "../caller.ts";
import { sameNetwork } from "../client-address.ts";
import { problem } from "../problem.ts";
import { isSpent, refusedDeliveryBucket, spendRequest } from "../rate-limit.ts";
import { withinDefaultLimit } from "../request-body-limit.ts";

export const githubWebhookPath = "/integrations/github/webhook";

const deliveriesAtOnce = 4;
const deliveriesAtOncePerAddress = 2;
const waitingAtOnce = 32;
const waitingAtOncePerAddress = 8;
const placeDeadlineMs = 5_000;
const bodyDeadlineMs = 10_000;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const changesList = /^(repository|installation|installation_repositories)$/;

const repository = z.object({ id: z.number().int() });
const side = z.object({ repo: repository.nullable() });
const PullRequestDelivery = z
  .object({
    repository,
    pull_request: z.object({
      number: z.number().int(),
      head: side,
      base: side,
    }),
  })
  .transform(({ repository, pull_request: { number, head, base } }) => ({
    repositoryId: repository.id,
    number,
    fromFork: head.repo?.id !== base.repo?.id,
  }));
const CheckSuiteDelivery = z
  .object({ repository, check_suite: z.object({ head_sha: z.string() }) })
  .transform((sent) => ({
    repositoryId: sent.repository.id,
    headSha: sent.check_suite.head_sha,
  }));
const StatusDelivery = z
  .object({ repository, sha: z.string() })
  .transform((sent) => ({
    repositoryId: sent.repository.id,
    headSha: sent.sha,
  }));
const changesPullRequests = new Map<
  string,
  z.ZodType<ReadHint & { fromFork?: boolean }>
>([
  ["pull_request", PullRequestDelivery],
  ["pull_request_review", PullRequestDelivery],
  ["check_suite", CheckSuiteDelivery],
  ["status", StatusDelivery],
]);

type Waiting = { address: string; admit: (admitted: boolean) => void };

const ofNetwork = (address: string, all: string[]) =>
  all.filter((other) => sameNetwork(address, other)).length;

export function registerGitHubWebhook(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, listRepositories, now }: AppDependencies,
): void {
  const inWork: string[] = [];
  const waiting: Waiting[] = [];

  const fits = (address: string) =>
    inWork.length < deliveriesAtOnce &&
    ofNetwork(address, inWork) < deliveriesAtOncePerAddress;

  async function takePlace(address: string): Promise<boolean> {
    if (fits(address)) {
      inWork.push(address);
      return true;
    }
    const addresses = waiting.map((delivery) => delivery.address);
    if (
      waiting.length >= waitingAtOnce ||
      ofNetwork(address, addresses) >= waitingAtOncePerAddress
    ) {
      return false;
    }
    const { promise, resolve: admit } = Promise.withResolvers<boolean>();
    const delivery = { address, admit };
    waiting.push(delivery);
    const deadline = setTimeout(() => {
      waiting.splice(waiting.indexOf(delivery), 1);
      admit(false);
    }, placeDeadlineMs);
    return promise.finally(() => clearTimeout(deadline));
  }

  function leavePlace(address: string) {
    inWork.splice(inWork.indexOf(address), 1);
    const next = waiting.find((delivery) => fits(delivery.address));
    if (!next) return;
    waiting.splice(waiting.indexOf(next), 1);
    inWork.push(next.address);
    next.admit(true);
  }

  async function receive(
    c: Context<AppEnv>,
    { appId, webhookSecrets }: StoredGitHubApp,
    signature: string,
  ): Promise<Response> {
    const refusals = refusedDeliveryBucket(clientInfo(c).ip);
    if (await isSpent(db, refusals, now())) return problem(c, "rate-limited");
    let body = Buffer.alloc(0);
    const late = Promise.withResolvers<Response>();
    const deadline = setTimeout(() => {
      late.resolve(c.body(null, 408, { connection: "close" }));
    }, bodyDeadlineMs);
    const refused = await Promise.race([
      late.promise,
      withinDefaultLimit(c, async () => {
        body = Buffer.from(await c.req.arrayBuffer());
      }).catch(() => c.body(null, 400)),
    ]).finally(() => clearTimeout(deadline));
    const at = now();
    if (
      refused ||
      !isSigned(secretKey, webhookSecrets, body, signature, at.getTime())
    ) {
      await spendRequest(db, refusals, at);
      return refused ?? problem(c, "unauthenticated");
    }
    await noteDelivery(db, appId);
    const event = c.req.header("x-github-event") ?? "";
    if (changesList.test(event)) {
      listRepositories().catch((error) => {
        process.stderr.write(`github webhook: ${String(error)}\n`);
      });
    }
    const Delivery = changesPullRequests.get(event);
    if (Delivery) {
      const hint = Delivery.safeParse(jsonOf(body)).data;
      if (!hint) return c.body(null, 400);
      await wantReads(db, hint);
      if (event === "pull_request" && !hint.fromFork) {
        await wantPulls(db, hint.repositoryId);
      }
    }
    return c.body(null, 202);
  }

  app.post(githubWebhookPath, async (c) => {
    const connected = await findGitHubApp(db);
    if (!connected) return problem(c, "not-found");
    const header = c.req.header("x-hub-signature-256") ?? "";
    const signature = signaturePattern.exec(header)?.[1];
    if (!signature) return problem(c, "unauthenticated");
    const address = clientInfo(c).ip ?? "0.0.0.0";
    if (!(await takePlace(address))) return c.body(null, 503);
    try {
      return await receive(c, connected, signature);
    } finally {
      leavePlace(address);
    }
  });
  app.all(githubWebhookPath, (c) => problem(c, "not-found"));
}
