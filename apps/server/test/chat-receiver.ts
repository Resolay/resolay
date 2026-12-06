import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll } from "vitest";

export type ChatReply = {
  status: number;
  body?: string;
  headers?: Record<string, string>;
};

export type PostedMessage = { headers: IncomingHttpHeaders; body: unknown };

export type ChatReceiver = {
  url: string;
  posted: PostedMessage[];
  answerWith: (replies: readonly ChatReply[]) => void;
  waitFor: (count: number, timeoutMs?: number) => Promise<PostedMessage[]>;
};

export const discordAccepted: ChatReply = { status: 204 };

export const slackAccepted: ChatReply = { status: 200, body: "ok" };

export const discordUnknownWebhook: ChatReply = {
  status: 404,
  body: JSON.stringify({ code: 10015, message: "Unknown Webhook" }),
};

export const slackSays = (text: string, status = 200): ChatReply => ({
  status,
  body: text,
});

export const discordRateLimitedInBody = (seconds: number): ChatReply => ({
  status: 429,
  body: JSON.stringify({ retry_after: seconds }),
});

export const rateLimitedByHeader = (seconds: number): ChatReply => ({
  status: 429,
  body: "rate_limited",
  headers: { "retry-after": String(seconds) },
});

export const serviceBroken: ChatReply = { status: 500 };

const servers: { close: () => void }[] = [];
afterAll(() => {
  for (const server of servers.splice(0)) server.close();
});

export async function startChatReceiver(): Promise<ChatReceiver> {
  const posted: PostedMessage[] = [];
  let replies: ChatReply[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      posted.push({
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      const reply = replies.shift() ?? discordAccepted;
      response.writeHead(reply.status, reply.headers ?? {});
      response.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhooks/channel/tok3`,
    posted,
    answerWith(next) {
      replies = [...next];
    },
    async waitFor(count, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (posted.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return posted;
    },
  };
}
