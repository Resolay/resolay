import type { CommentId, TaskDetail } from "@resolay/schema";
import { useRef, useState } from "react";
import { useActorNames } from "../names.ts";
import { focusPageHeading } from "../shell/command-host.tsx";
import { MentionLine, useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";
import type { MentionSource } from "../ui/markdown.tsx";
import { CommentForm } from "./task.tsx";

export function AgentMentionBox({
  task: { id, identifier },
  mentions,
}: {
  task: TaskDetail;
  mentions: MentionSource;
}) {
  const { byTask, problem } = useAgentMentions();
  const mention = byTask.get(id);
  const actorName = useActorNames();
  const [reply, setReply] = useState<{ to: CommentId; name: string }>();
  const opener = useRef<HTMLButtonElement>(null);
  const openReply = () => {
    const to = mention?.commentId;
    const thread = document
      .getElementById(`comment-${to}`)
      ?.closest("[data-thread]")
      ?.querySelector<HTMLElement>("[data-reply]");
    if (thread instanceof HTMLButtonElement) thread.click();
    else if (thread) thread.focus();
    else if (to && mention.task.holderId)
      setReply({ to, name: actorName(mention.task.holderId) });
  };
  const close = () => {
    setReply(undefined);
    if (opener.current) opener.current.focus();
    else focusPageHeading();
  };
  return (
    <>
      {problem}
      {mention && (
        <section aria-label="Mention from an agent" className="mb-4">
          <MentionLine
            mention={mention}
            className="rounded-lg border border-line bg-surface px-3 py-2 text-[13px] max-sm:flex-wrap"
          >
            <Button ref={opener} className="ml-auto" onClick={openReply}>
              Reply
            </Button>
            <Button
              variant="ghost"
              className="whitespace-nowrap"
              onClick={() => {
                mention.markRead();
                focusPageHeading();
              }}
            >
              Mark as read
            </Button>
          </MentionLine>
        </section>
      )}
      {reply && (
        <CommentForm
          taskId={id}
          {...{ identifier, mentions }}
          reply={{ ...reply, focusOnMount: true, onClose: close }}
        />
      )}
    </>
  );
}
