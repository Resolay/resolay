import type { ChatTarget } from "@resolay/schema";
import type { ChatNotice } from "./content.ts";
import { discordMessage } from "./discord.ts";
import { slackMessage } from "./slack.ts";

export type ChatResponse = {
  status: number;
  body: string;
  retryAfterSeconds: number | null;
};

export type ChatOutcome =
  | { kind: "delivered" }
  | { kind: "gone" }
  | { kind: "failed"; retryAfterSeconds: number | null };

type ChatTargetRules = {
  message: (notice: ChatNotice) => object;
  outcomeOf: (response: ChatResponse) => ChatOutcome;
};

function accepted(status: number): boolean {
  return status >= 200 && status < 300;
}

function deletedOnTheChatSide(status: number): boolean {
  return status === 404 || status === 410;
}

const rateLimited = 429;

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
    outcomeOf: ({ status, body, retryAfterSeconds }) => {
      if (accepted(status)) return { kind: "delivered" };
      if (deletedOnTheChatSide(status)) return { kind: "gone" };
      return {
        kind: "failed",
        retryAfterSeconds:
          status === rateLimited
            ? (retryAfterSeconds ?? discordBodyRetryAfterSeconds(body))
            : null,
      };
    },
  },
  slack: {
    message: slackMessage,
    outcomeOf: ({ status, body, retryAfterSeconds }) => {
      if (
        deletedOnTheChatSide(status) ||
        slackBodiesThatMeanGone.has(body.trim())
      ) {
        return { kind: "gone" };
      }
      if (accepted(status)) return { kind: "delivered" };
      return {
        kind: "failed",
        retryAfterSeconds: status === rateLimited ? retryAfterSeconds : null,
      };
    },
  },
};
