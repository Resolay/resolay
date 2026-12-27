import type { DiscussionComment } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { meQuery } from "../api.ts";
import type { Names } from "../changes.ts";
import { keptCommentDraft } from "../comment-draft.ts";
import { Button } from "../ui/button.tsx";
import type { MentionSource } from "../ui/markdown.tsx";
import { CommentCard, CommentForm } from "./task.tsx";

export function CommentThread({
  first,
  replies,
  ...shared
}: {
  first: DiscussionComment;
  replies: readonly DiscussionComment[];
  names: Names;
  mentions: MentionSource;
  identifier: string;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [replying, setReplying] = useState<"kept" | "asked" | null>(() =>
    keptCommentDraft(me.id, `${first.taskId}/${first.id}`) ? "kept" : null,
  );
  const thread = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const name = shared.names.actor(first.authorId);
  const close = () => {
    const focused = document.activeElement ?? document.body;
    const elsewhere =
      focused !== document.body && !thread.current?.contains(focused);
    flushSync(() => setReplying(null));
    if (!elsewhere) opener.current?.focus();
  };
  return (
    <>
      <CommentCard
        comment={first}
        note={first.parentId && "Reply to an earlier entry"}
        {...shared}
      />
      <div
        ref={thread}
        className={`ml-3 grid gap-2 border-l pt-2 pl-3 empty:hidden ${replies.length > 0 || replying ? "border-line" : "border-transparent"}`}
      >
        {replies.length > 0 && (
          <ol aria-label={`Replies to ${name}`} className="grid gap-2">
            {replies.map((reply) => (
              <li key={reply.id}>
                <CommentCard comment={reply} {...shared} />
              </li>
            ))}
          </ol>
        )}
        {replying ? (
          <CommentForm
            taskId={first.taskId}
            identifier={shared.identifier}
            mentions={shared.mentions}
            reply={{
              to: first.id,
              name,
              focusOnMount: replying === "asked",
              onClose: close,
            }}
          />
        ) : (
          (first.deletedAt === null || replies.length > 0) && (
            <Button
              ref={opener}
              data-reply=""
              variant="ghost"
              className="justify-self-start"
              aria-label={`Reply to ${name}`}
              onClick={() => setReplying("asked")}
            >
              Reply
            </Button>
          )
        )}
      </div>
    </>
  );
}
