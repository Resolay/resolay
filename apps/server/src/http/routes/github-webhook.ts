import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { z } from "zod";
import {
  findGitHubApp,
  noteDelivery,
  type StoredGitHubApp,
} from "../../db/github.ts";
import { wantReads } from "../../db/pull-requests.ts";
import { jsonOf } from "../../github/client.ts";
import { isSigned } from "../../github/webhook-secrets.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, clientInfo } from "../caller.ts";
import { problem } from "../problem.ts";
import { isSpent, refusedDeliveryBucket, spendRequest } from "../rate-limit.ts";
import { withinDefaultLimit } from "../request-body-limit.ts";

export const githubWebhookPath = "/integrations/github/webhook";

const deliveriesAtOnce = 4;
const bodyDeadlineMs = 10_000;
const signaturePattern = /^sha256=([0-9a-f]{64})$/;
const changesList = /^(repository|installation|installation_repositories)$/;
const changesPullRequest = /^(pull_request|pull_request_review|check_suite)$/;

const Delivery = z.object({
  repository: z.object({ id: z.number().int() }),
  pull_request: z.object({ number: z.number().int() }).optional(),
  check_suite: z.object({ head_sha: z.string() }).optional(),
});

export function registerGitHubWebhook(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, listRepositories, now }: AppDependencies,
): void {
  let inWork = 0;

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
      }),
    ]).finally(() => clearTimeout(deadline));
    if (refused) return refused;
    const at = now();
    if (!isSigned(secretKey, webhookSecrets, body, signature, at.getTime())) {
      await spendRequest(db, refusals, at);
      return problem(c, "unauthenticated");
    }
    await noteDelivery(db, appId);
    const event = c.req.header("x-github-event") ?? "";
    if (changesList.test(event)) {
      listRepositories().catch((error) => {
        process.stderr.write(`github webhook: ${String(error)}\n`);
      });
    }
    if (changesPullRequest.test(event)) {
      const delivery = Delivery.safeParse(jsonOf(body)).data;
      if (!delivery) return c.body(null, 400);
      const { repository, pull_request: pull, check_suite: suite } = delivery;
      await wantReads(db, repository.id, pull?.number, suite?.head_sha);
    }
    return c.body(null, 202);
  }

  app.post(githubWebhookPath, async (c) => {
    const connected = await findGitHubApp(db);
    if (!connected) return problem(c, "not-found");
    const header = c.req.header("x-hub-signature-256") ?? "";
    const signature = signaturePattern.exec(header)?.[1];
    if (!signature) return problem(c, "unauthenticated");
    if (inWork >= deliveriesAtOnce) return c.body(null, 503);
    inWork += 1;
    try {
      return await receive(c, connected, signature);
    } finally {
      inWork -= 1;
    }
  });
  app.all(githubWebhookPath, (c) => problem(c, "not-found"));
}
