import {
  deleteCommentRoute,
  reopenCommentRoute,
  resolveCommentRoute,
  setCommentReactionRoute,
  updateCommentRoute,
} from "@resolay/schema";
import { reaction } from "./command-input.ts";
import { routeCommand } from "./write-commands.ts";

export const commentUsage = `  resolay comment edit COMMENT (--body TEXT | --body-file FILE|-)
                       [--if-match TIME]
  resolay comment delete|resolve|reopen COMMENT
  resolay comment react COMMENT --emoji EMOJI [--no-active]`;

export const commentCommands = [
  ["comment edit", routeCommand(updateCommentRoute)],
  ["comment delete", routeCommand(deleteCommentRoute)],
  ["comment resolve", routeCommand(resolveCommentRoute)],
  ["comment reopen", routeCommand(reopenCommentRoute)],
  [
    "comment react",
    routeCommand(setCommentReactionRoute, { fields: reaction }),
  ],
] as const;
