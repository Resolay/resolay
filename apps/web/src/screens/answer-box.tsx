import type { CommentId, TaskDetail, TimelineItem } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { meQuery, timelineQuery } from "../api.ts";
import { type DraftSlot, keptCommentDraft } from "../comment-draft.ts";
import { openQuestion } from "../hand-back.ts";
import { mentions as names } from "../markdown/format.ts";
import { focusPageHeading, usePageCommands } from "../shell/command-host.tsx";
import { useActorLookup } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Markdown, type MentionSource } from "../ui/markdown.tsx";
import { ShortWhen } from "../ui/when.tsx";
import { CommentForm, type HandedBack, Handoff } from "./task.tsx";

type Props = {
  task: TaskDetail;
  mentions: MentionSource;
  isOpen: boolean;
  returned: HandedBack;
};

function Box(props: {
  words: string;
  at: string;
  note: { body: string; deletedAt: string | null } | null;
  children: ReactNode;
}) {
  const id = useId();
  const text = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [whole, setWhole] = useState(false);
  useEffect(() => {
    const frame = text.current?.parentElement;
    if (!text.current || !frame) return;
    const size = new ResizeObserver(() => {
      if (frame.scrollHeight > frame.clientHeight) setLong(true);
    });
    size.observe(text.current);
    return () => size.disconnect();
  }, []);
  const body = props.note?.deletedAt
    ? "The text was deleted."
    : props.note?.body;
  return (
    <section
      aria-labelledby={id}
      className="mb-6 grid gap-2 rounded-lg border border-line bg-surface px-3 py-2.5 text-[13px] wrap-anywhere"
    >
      <h2 id={id} className="font-medium">
        {props.words} · <ShortWhen at={props.at} />
      </h2>
      <div className={whole ? "" : "max-h-[8lh] overflow-hidden"}>
        <div ref={text}>{body && <Markdown source={body} />}</div>
      </div>
      {long && (
        <Button
          variant="ghost"
          className="justify-self-start"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
        >
          {whole ? "Show less" : "Show all"}
        </Button>
      )}
      <div>{props.children}</div>
    </section>
  );
}

function GiveBack({ task, mentions, returned }: Props) {
  const [giving, setGiving] = useState<HandedBack>(null);
  const shown = giving ?? returned;
  const title = `Give back to ${shown?.name}…`;
  usePageCommands(task.identifier, () =>
    shown?.canTake
      ? [{ id: "give-back", label: title, run: () => setGiving(shown) }]
      : [],
  );
  if (!shown) return null;
  const { name, item } = shown;
  const { actorId, createdAt } = item.change;
  const assigned = task.assigneeId === actorId;
  return (
    <Box
      words={`${name} handed this to you`}
      at={createdAt}
      note={item.handoff}
    >
      {shown.canTake ? (
        <Handoff
          {...{ task, mentions, title }}
          description={`${name} gets this task back.${assigned ? " Write a note, so that it hears of this." : ""}`}
          delegateId={assigned ? null : actorId}
          giveBack
          dialog={{
            open: giving !== null,
            onOpenChange: (open) => setGiving(open ? shown : null),
          }}
        />
      ) : (
        <p className="text-ink-muted">
          {name} can no longer take this task. Use Delegate to… to give it to
          someone else.
        </p>
      )}
    </Box>
  );
}

const commentsOf = (timeline: readonly TimelineItem[]) =>
  timeline.flatMap((item) => (item.kind === "comment" ? [item.comment] : []));

function Question({ task, mentions, isOpen }: Props) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: timeline } = useSuspenseQuery(timelineQuery(task.identifier));
  const lookup = useActorLookup();
  const opener = useRef<HTMLButtonElement>(null);
  const slotOf = (id: CommentId): DraftSlot => `${task.id}/${id}/answer`;
  const [reply, setReply] = useState(() => {
    const kept = commentsOf(timeline).find(({ id }) =>
      keptCommentDraft(me.id, slotOf(id)),
    );
    return kept ? { to: kept.id, focusOnMount: false } : null;
  });
  const asked =
    isOpen && lookup(task.holderId).actor?.kind === "agent"
      ? openQuestion(timeline, task, me.id, (body) => names(body, me.handle))
      : null;
  const question =
    commentsOf(timeline).find(({ id }) => id === reply?.to) ?? asked;
  const name = question ? lookup(question.authorId).name : "";
  const start = () => {
    if (question) setReply({ to: question.id, focusOnMount: true });
  };
  usePageCommands(task.identifier, () =>
    question ? [{ id: "answer", label: `Reply to ${name}…`, run: start }] : [],
  );
  if (!question) return null;
  const holds = task.holderId === question.authorId;
  const onClose = () => {
    flushSync(() => setReply(null));
    if (document.activeElement !== document.body) return;
    if (opener.current) opener.current.focus();
    else focusPageHeading();
  };
  const warning = holds
    ? null
    : `${name} no longer has this task and does not get your reply unless you mention it.`;
  return (
    <Box
      key={question.id}
      words={`${name} ${holds ? "has this task and " : ""}mentioned you`}
      at={question.createdAt}
      note={question}
    >
      {reply ? (
        <CommentForm
          {...{ mentions, taskId: task.id, identifier: task.identifier }}
          reply={{
            ...reply,
            name,
            slot: slotOf(question.id),
            warning,
            onClose,
          }}
        />
      ) : (
        <Button ref={opener} onClick={start}>
          Reply
        </Button>
      )}
    </Box>
  );
}

export function AnswerBox(props: Props) {
  return (
    <>
      <GiveBack {...props} />
      <Question {...props} />
    </>
  );
}
