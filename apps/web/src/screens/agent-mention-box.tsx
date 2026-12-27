import type { TaskId } from "@resolay/schema";
import { focusPageHeading } from "../shell/command-host.tsx";
import { MentionLine, useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";

function openReply(commentId: string) {
  const reply =
    document
      .getElementById(`comment-${commentId}`)
      ?.closest("[data-thread]")
      ?.querySelector<HTMLElement>("[data-reply]") ??
    document.querySelector<HTMLElement>("[data-new-comment]");
  if (reply instanceof HTMLButtonElement) reply.click();
  else reply?.focus();
}

export function AgentMentionBox({ taskId }: { taskId: TaskId }) {
  const { byTask, problem } = useAgentMentions();
  const mention = byTask.get(taskId);
  return (
    <>
      {problem}
      {mention && (
        <section aria-label="Mention from an agent" className="mb-4">
          <MentionLine
            mention={mention}
            className="rounded-lg border border-line bg-surface px-3 py-2 text-[13px] max-sm:flex-wrap"
          >
            <Button
              className="ml-auto"
              onClick={() => openReply(mention.commentId)}
            >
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
    </>
  );
}
