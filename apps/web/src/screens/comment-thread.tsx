import {
  type DiscussionComment,
  reopenCommentRoute,
  resolveCommentRoute,
  type TimelineItem,
} from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, captureSession, meQuery, timelineQuery } from "../api.ts";
import type { Names } from "../changes.ts";
import { keptCommentDraft } from "../comment-draft.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import type { MentionSource } from "../ui/markdown.tsx";
import { CommentCard, CommentForm } from "./task.tsx";

type FocusMove = { to: boolean; from: HTMLElement | null };

function previewOf(body: string): string {
  const plain =
    body
      .slice(0, 300)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, a: string) => a.trim() || "Image")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~#>]+/g, "")
      .replace(/\s+/gu, " ")
      .trim() || body.trim();
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
}

export function CommentThread({
  first,
  replies,
  anchor = null,
  ...shared
}: {
  first: DiscussionComment;
  replies: readonly DiscussionComment[];
  anchor?: string | null;
  names: Names;
  mentions: MentionSource;
  identifier: string;
}) {
  const client = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const replySlot = `${first.taskId}/${first.id}` as const;
  const [replying, setReplying] = useState<"kept" | "asked" | null>(() =>
    keptCommentDraft(me.id, replySlot) ? "kept" : null,
  );
  const resolvable =
    first.type === "comment" && !first.parentId && !first.deletedAt;
  const resolved =
    resolvable && first.resolvedAt !== null && first.resolvedById !== null;
  const all = [first, ...replies];
  const hasAnchor = Boolean(
    anchor && all.some((c) => !c.deletedAt && anchor === `comment-${c.id}`),
  );
  const hasDraft = (c: DiscussionComment) =>
    Boolean(keptCommentDraft(me.id, `${c.taskId}/${c.id}/edit`));
  const [expanded, setExpanded] = useState(
    () => hasAnchor || replying !== null || all.some(hasDraft),
  );
  const [seen, setSeen] = useState({ anchor, resolved });
  if (anchor !== seen.anchor || resolved !== seen.resolved) {
    setSeen({ anchor, resolved });
    if (resolved !== seen.resolved) {
      setExpanded(hasAnchor);
      if (resolved && !keptCommentDraft(me.id, replySlot)) setReplying(null);
    } else if (hasAnchor) setExpanded(true);
  }
  const wrapper = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLButtonElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const endToggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<FocusMove>(null);
  useLayoutEffect(() => {
    const move = pending.current;
    if (!move || move.to !== resolved) return;
    pending.current = null;
    const active = document.activeElement ?? document.body;
    if (active !== document.body && !wrapper.current?.contains(active)) return;
    const back = move.from?.isConnected ? move.from : endToggle.current;
    (resolved ? line.current : back)?.focus();
  }, [resolved]);
  const name = shared.names.actor(first.authorId);
  const actionLabel = resolved ? "Reopen thread" : "Resolve thread";
  const toggle = useMutation({
    onMutate: () => captureSession(client),
    mutationFn: (next: boolean) =>
      api.request(next ? resolveCommentRoute : reopenCommentRoute, {
        params: { id: first.id },
      }),
    onSuccess: (saved, _, session) => {
      if (!session?.isCurrent() || saved.type === "handoff") return;
      const { queryKey } = timelineQuery(shared.identifier);
      const put = (i: TimelineItem) =>
        i.kind === "comment" && i.comment.id === saved.id
          ? { ...i, comment: saved }
          : i;
      client.setQueryData(queryKey, (items) => items?.map(put));
      void client.invalidateQueries({ queryKey });
    },
    onError: () => {
      pending.current = null;
    },
  });
  const startToggle = (from: HTMLElement | null) => {
    from?.focus();
    if (toggle.isPending) return;
    pending.current = { to: !resolved, from };
    toggle.mutate(!resolved);
  };
  const close = () => {
    const focused = document.activeElement ?? document.body;
    const elsewhere =
      focused !== document.body && !thread.current?.contains(focused);
    flushSync(() => setReplying(null));
    if (!elsewhere) opener.current?.focus();
  };
  const open = !resolved || expanded;
  const actions = resolvable ? { [actionLabel]: startToggle } : undefined;
  const canReply = !replying && (!first.deletedAt || replies.length > 0);
  const summary = resolved && (
    <button
      ref={line}
      type="button"
      aria-expanded={open}
      onClick={() => setExpanded((was) => !was)}
      className={`flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-lg border border-line bg-surface px-3 py-2 text-left text-[13px] text-ink-muted hover:bg-hover any-pointer-coarse:min-h-11 ${open ? "mb-2" : ""}`}
    >
      <span className="max-w-24 shrink truncate font-medium text-ink sm:max-w-36">
        {name}
      </span>{" "}
      <span className="min-w-12 flex-1 truncate">{previewOf(first.body)}</span>{" "}
      <span className="shrink-0 text-xs">
        {replies.length} {replies.length === 1 ? "reply" : "replies"}
      </span>{" "}
      <span className="max-w-28 shrink truncate text-xs sm:max-w-44">
        Resolved by{" "}
        {first.resolvedById && shared.names.actor(first.resolvedById)}
      </span>
    </button>
  );
  if (!open)
    return (
      <div ref={wrapper} className="grid min-w-0">
        {summary}
      </div>
    );
  return (
    <div ref={wrapper} className="grid min-w-0">
      {summary}
      <CommentCard
        comment={first}
        note={first.parentId && "Reply to an earlier entry"}
        extraActions={actions}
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
        {replying && (
          <CommentForm
            taskId={first.taskId}
            identifier={shared.identifier}
            mentions={shared.mentions}
            reply={{
              to: first.id,
              name,
              resolved,
              focusOnMount: replying === "asked",
              onClose: close,
            }}
          />
        )}
        {(canReply || (replying && resolvable)) && (
          <div className="flex flex-wrap items-center gap-2">
            {canReply && (
              <Button
                ref={opener}
                variant="ghost"
                aria-label={`Reply to ${name}`}
                onClick={() => setReplying("asked")}
              >
                Reply
              </Button>
            )}
            {resolvable && (
              <Button
                ref={endToggle}
                variant="ghost"
                onClick={() => startToggle(null)}
              >
                {actionLabel}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="mt-2 empty:hidden">
        <ErrorAlert error={toggle.error} />
      </div>
    </div>
  );
}
