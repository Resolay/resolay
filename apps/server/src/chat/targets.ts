import type { ChatTarget } from "@resolay/schema";
import type { Outcome } from "../events/dispatcher.ts";
import type { PostResult } from "../events/http-post.ts";
import type { ChatNotice, Segment } from "./content.ts";
import { discordLine, discordMessage } from "./discord.ts";
import { slackLine, slackMessage } from "./slack.ts";

export type ChatResponse = Extract<PostResult, { kind: "response" }>;

export type ChatTargetRules = {
  message: (notice: ChatNotice) => object;
  lineMessage: (line: Segment[]) => object;
  outcomeOf: (response: ChatResponse) => Outcome;
};

function accepted(status: number): boolean {
  return status >= 200 && status < 300;
}

function deletedOnTheChatSide(status: number): boolean {
  return status === 404 || status === 410;
}

export const rateLimited = 429;

function discordBodyRetryAfterSeconds(body: string): number | null {
  try {
    const { retry_after: retryAfter } = JSON.parse(body) as {
      retry_after?: unknown;
    };
    return typeof retryAfter === "number" && retryAfter >= 0
      ? Math.ceil(retryAfter)
      : null;
  } catch {
    return null;
  }
}

const slackBodiesThatMeanGone = new Set([
  "no_service",
  "no_active_hooks",
  "invalid_token",
  "team_disabled",
  "channel_not_found",
  "channel_is_archived",
]);

export const chatTargets: Record<ChatTarget, ChatTargetRules> = {
  discord: {
    message: discordMessage,
    lineMessage: discordLine,
    outcomeOf: ({ status, body, retryAfterSeconds }) => {
      if (accepted(status)) return { kind: "succeeded", status };
      if (deletedOnTheChatSide(status)) return { kind: "gone", status };
      return {
        kind: "failed",
        status,
        error: null,
        retryAfterSeconds:
          status === rateLimited
            ? (retryAfterSeconds ?? discordBodyRetryAfterSeconds(body))
            : null,
      };
    },
  },
  slack: {
    message: slackMessage,
    lineMessage: slackLine,
    outcomeOf: ({ status, body, retryAfterSeconds }) => {
      if (
        deletedOnTheChatSide(status) ||
        slackBodiesThatMeanGone.has(body.trim())
      ) {
        return { kind: "gone", status };
      }
      if (accepted(status)) return { kind: "succeeded", status };
      return {
        kind: "failed",
        status,
        error: null,
        retryAfterSeconds: status === rateLimited ? retryAfterSeconds : null,
      };
    },
  },
};
