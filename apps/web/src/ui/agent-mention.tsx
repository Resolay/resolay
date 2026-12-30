import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { holderMentionsQuery, networkFailures } from "../api.ts";
import { useInboxChanges } from "../screens/inbox.tsx";
import type { AgentMention } from "../task-list.ts";
import { useActorLookup } from "./actor-name.tsx";
import { Button } from "./button.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { useOnline } from "./use-online.ts";
import { ShortWhen } from "./when.tsx";

export function useAgentMentions(enabled = true) {
  const list = useQuery({ ...holderMentionsQuery, enabled });
  const inbox = useInboxChanges();
  const mentions = ((enabled && list.data) || [])
    .flatMap(({ id, task, holderMention }): AgentMention[] => {
      const markRead = () => inbox.markRead(id, true, task.identifier);
      return holderMention ? [{ ...holderMention, task, markRead }] : [];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  const failed =
    useOnline() && enabled && list.isError && !networkFailures.has(list.error);
  return {
    byTask: new Map(mentions.map((mention) => [mention.task.id, mention])),
    isPending: enabled && list.isPending && !list.failureCount,
    problem: (
      <div className="mx-2 mt-2 flex items-center gap-2 text-sm empty:hidden">
        <ErrorAlert error={inbox.error} />
        {failed && <span role="alert">Mentions could not load.</span>}
        {failed && (
          <Button disabled={list.isFetching} onClick={() => list.refetch()}>
            Retry
          </Button>
        )}
      </div>
    ),
  };
}

export function MentionLine({
  mention: { task, commentId, text, at, markRead },
  onOpen,
  onKeyDown,
  id,
  className,
  children,
}: {
  mention: AgentMention;
  onOpen?: (identifier: string, click: MouseEvent) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLAnchorElement>) => void;
  id?: string;
  className: string;
  children?: ReactNode;
}) {
  const { name } = useActorLookup()(task.holderId, "An agent");
  return (
    <div className={`flex min-w-0 items-center gap-2 ${className}`}>
      <Link
        id={id}
        data-mention=""
        onKeyDown={onKeyDown}
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        hash={`comment-${commentId}`}
        onClick={(click) => onOpen?.(task.identifier, click)}
        className="relative z-10 flex min-w-0 gap-2 text-ink-muted hover:underline"
      >
        <span className="flex max-w-2/3 shrink-0 font-medium text-ink">
          <span className="truncate">{name}</span>
          <span className="shrink-0 whitespace-pre"> mentions you</span>
        </span>
        <span className="truncate">{text}</span>
      </Link>
      <ShortWhen at={at} />
      {children ?? (
        <Menu>
          <MenuTrigger
            aria-label={`Actions for the mention on ${task.identifier}`}
            className="relative z-10 grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
          >
            <span aria-hidden>⋯</span>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem onSelect={markRead}>Mark as read</MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  );
}
