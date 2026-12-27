import type { Project, TaskDetail, TimelineItem } from "@resolay/schema";
import { queryOptions, useSuspenseQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { membersQuery, meQuery } from "../api.ts";
import { handedBack } from "../hand-back.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import { useTeamActors } from "../team-actors.ts";
import { useActorLookup } from "../ui/actor-name.tsx";
import { loadMarkdownView, type MentionSource } from "../ui/markdown.tsx";
import { ShortWhen } from "../ui/when.tsx";
import { useUnsent } from "../unsent.ts";
import { Handoff } from "./task.tsx";
import { BlockingTasks } from "./task-relations.tsx";

export const markdownViewQuery = queryOptions({
  queryKey: ["markdown-view"],
  queryFn: loadMarkdownView,
  staleTime: Number.POSITIVE_INFINITY,
});

export function useHandedBack(
  task: TaskDetail,
  project: Project,
  timeline: readonly TimelineItem[],
) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const eligible = useTeamActors(project, members);
  const shown = handedBack(timeline, task, me.id);
  const { actor, name } = useActorLookup()(shown?.item.change.actorId ?? null);
  if (!shown || !actor) return null;
  const canGiveBack =
    shown.canReturn &&
    [...eligible.members, ...eligible.others].some(({ id }) => id === actor.id);
  const hint = `${name} does not get this comment unless you mention it.`;
  return {
    ...shown,
    name,
    canGiveBack,
    hint: canGiveBack && actor.kind === "agent" && hint,
  };
}

type Props = {
  task: TaskDetail;
  mentions: MentionSource;
  returned: ReturnType<typeof useHandedBack>;
  onSent: () => void;
};

function Note({ source }: { source: string }) {
  const { data: view } = useSuspenseQuery(markdownViewQuery);
  if (source.length <= 400 && source.split(/\n+/).length <= 8)
    return <view.MarkdownView source={source} />;
  return (
    <details className="group">
      <summary className="cursor-pointer text-ink-muted after:underline after:content-['Show_all'] group-open:after:content-['Show_less']">
        <span className="text-ink group-open:hidden">
          <view.MarkdownExcerpt source={source} />{" "}
        </span>
      </summary>
      <view.MarkdownView source={source} />
    </details>
  );
}

export function HandedBackBox({ task, mentions, returned, onSent }: Props) {
  const headingId = useId();
  const [giving, setGiving] = useState<Props["returned"]>(null);
  const shown = giving ?? returned;
  const title = `Give back to ${shown?.name}…`;
  const start = {
    id: "give-back",
    label: title,
    worksOffline: true,
    run: () => setGiving(shown),
  };
  const pending = useUnsent().some(
    ({ slot }) => slot === `${task.id}/${shown?.item.change.id}/give`,
  );
  const available = shown?.canGiveBack && !pending;
  usePageCommands(task.identifier, () => (available ? [start] : []));
  if (!shown) return null;
  const { name, item } = shown;
  const { id, actorId, createdAt } = item.change;
  const assigned = task.assigneeId === actorId;
  const over = returned?.item.change.id !== id;
  const description = over
    ? "This task was closed, archived or handed on, so you cannot give it back. Your note is not kept when you close this."
    : `${name} gets this task back.${assigned ? " Add a note to notify them." : ""}`;
  const onOpenChange = (open: boolean) => setGiving(open ? shown : null);
  return (
    <section
      key={id}
      aria-labelledby={headingId}
      className="mb-6 grid gap-2 rounded-lg border border-line bg-surface px-3 py-2.5 text-[13px] wrap-anywhere"
    >
      <h2 id={headingId} className="font-medium">
        {name} handed this to you · <ShortWhen at={createdAt} />
      </h2>
      {item.handoff?.deletedAt
        ? "The note was deleted."
        : item.handoff && <Note source={item.handoff.body} />}
      <BlockingTasks task={task} />
      {giving || available ? (
        <div>
          <Handoff
            {...{ task, mentions, title, description, returned: id, over }}
            onSent={onSent}
            delegateId={assigned ? null : actorId}
            dialog={{ open: giving !== null, onOpenChange }}
          />
        </div>
      ) : shown.canReturn && !pending ? (
        <p className="text-ink-muted">
          {name} can no longer take this task. Use Delegate to… to give it to
          someone else.
        </p>
      ) : null}
    </section>
  );
}
