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
import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, captureSession, meQuery, timelineQuery } from "../api.ts";
import type { Names } from "../changes.ts";
import { keptCommentDraft } from "../comment-draft.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { MarkdownExcerpt, type MentionSource } from "../ui/markdown.tsx";
import { CommentCard, CommentForm } from "./task.tsx";

type FocusMove = { to: boolean; from: HTMLElement | null };

function activeIn(el: HTMLElement | null): boolean {
  const sel = globalThis.getSelection?.();
  const focus = document.activeElement;
  return Boolean(
    el &&
      ((focus && focus !== document.body && el.contains(focus)) ||
        el.querySelector('form, [data-open], [data-state="open"]') ||
        (sel &&
          !sel.isCollapsed &&
          sel.rangeCount > 0 &&
          sel.getRangeAt(0).intersectsNode(el))),
  );
}

export function CommentThread({
  first,
  replies,
  anchor = null,
  drafts,
  ...shared
}: {
  first: DiscussionComment;
  replies: readonly DiscussionComment[];
  anchor?: string | { id: string } | null;
  drafts?: Readonly<Record<string, string>> | undefined;
  names: Names;
  mentions: MentionSource;
  identifier: string;
}) {
  const client = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const replySlot = `${first.taskId}/${first.id}` as const;
  const initialDraft = (slot: `${typeof first.taskId}/${string}`) =>
    drafts ? (drafts[slot] ?? "") : keptCommentDraft(me.id, slot as never);
  const [replying, setReplying] = useState<"kept" | "asked" | null>(() =>
    initialDraft(replySlot) ? "kept" : null,
  );
  const resolvable = !first.parentId && !first.deletedAt;
  const resolved =
    resolvable && first.resolvedAt !== null && first.resolvedById !== null;
  const all = [first, ...replies];
  const target = typeof anchor === "object" ? anchor?.id : anchor;
  const hasAnchor = Boolean(
    target && all.some((c) => !c.deletedAt && target === `comment-${c.id}`),
  );
  const hasEditDraft = (fromInitial = false) =>
    all.some((c) => {
      const slot = `${c.taskId}/${c.id}/edit` as const;
      return Boolean(
        fromInitial ? initialDraft(slot) : keptCommentDraft(me.id, slot),
      );
    });
  const wrapper = useRef<HTMLDetailsElement>(null);
  const line = useRef<HTMLElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const endToggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<FocusMove>(null);
  const sending = useRef(false);
  const [source, setSource] = useState<"menu" | "end">("end");
  const [expanded, setExpanded] = useState(
    () => hasAnchor || replying !== null || (resolved && hasEditDraft(true)),
  );
  const [seen, setSeen] = useState({ anchor, resolved });
  if (anchor !== seen.anchor || resolved !== seen.resolved) {
    setSeen({ anchor, resolved });
    if (resolved !== seen.resolved) {
      if (!resolved && document.activeElement === line.current)
        pending.current ??= { to: false, from: null };
      const keep =
        hasAnchor ||
        (pending.current?.to !== resolved &&
          resolved &&
          (replying !== null ||
            Boolean(keptCommentDraft(me.id, replySlot)) ||
            hasEditDraft() ||
            activeIn(wrapper.current)));
      setExpanded(keep);
      if (resolved && !keep && !keptCommentDraft(me.id, replySlot))
        setReplying(null);
    } else if (hasAnchor) setExpanded(true);
  }
  useLayoutEffect(() => {
    if (!resolved && wrapper.current) wrapper.current.open = true;
    const move = pending.current;
    if (!move || move.to !== resolved) return;
    pending.current = null;
    const active = document.activeElement ?? document.body;
    if (active !== document.body && !wrapper.current?.contains(active)) return;
    (resolved
      ? line.current
      : move.from?.isConnected
        ? move.from
        : (endToggle.current ?? opener.current)
    )?.focus();
  }, [resolved]);
  const name = shared.names.actor(first.authorId);
  const resolver = first.resolvedById && shared.names.actor(first.resolvedById);
  const actionLabel = resolved ? "Reopen thread" : "Resolve thread";
  const toggle = useMutation({
    onMutate: () => captureSession(client),
    mutationFn: (next: boolean) =>
      api.request(next ? resolveCommentRoute : reopenCommentRoute, {
        params: { id: first.id },
      }),
    onSuccess: (saved, _, session) => {
      if (!session?.isCurrent()) return;
      const { queryKey } = timelineQuery(shared.identifier);
      const put = (i: TimelineItem): TimelineItem =>
        i.kind === "comment" && i.comment.id === saved.id
          ? { ...i, comment: { ...i.comment, ...saved } }
          : i;
      client.setQueryData(
        queryKey,
        (page) => page && { ...page, data: page.data.map(put) },
      );
      void client.invalidateQueries({ queryKey });
      void client.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: () => {
      pending.current = null;
    },
    onSettled: () => {
      sending.current = false;
    },
  });
  const startToggle = (from: HTMLElement | null) => {
    from?.focus();
    if (sending.current || toggle.isPending) return;
    sending.current = true;
    setSource(from ? "menu" : "end");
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
  const toggleError = toggle.variables !== resolved ? toggle.error : null;
  const actions = resolvable ? { [actionLabel]: startToggle } : undefined;
  const canReply = !replying && (!first.deletedAt || replies.length > 0);
  return (
    <details
      ref={wrapper}
      open={open}
      onToggle={(e) => {
        if (resolved && e.currentTarget.open !== expanded)
          setExpanded(e.currentTarget.open);
      }}
      className="min-w-0"
    >
      <summary
        ref={line}
        hidden={!resolved}
        className={`${resolved ? "flex" : "hidden"} w-full min-w-0 cursor-pointer list-none items-center gap-1.5 overflow-hidden rounded-lg border border-line bg-surface px-3 py-2 text-left text-[13px] text-ink-muted hover:bg-hover any-pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden ${open ? "mb-2" : ""}`}
      >
        <span className="max-w-24 shrink truncate font-medium text-ink sm:max-w-36">
          {name}
        </span>{" "}
        <span className="min-w-12 flex-1 truncate">
          {resolved && (
            <Suspense fallback={null}>
              <MarkdownExcerpt source={first.body} />
            </Suspense>
          )}
        </span>{" "}
        <span className="shrink-0 text-xs">
          {replies.length} {replies.length === 1 ? "reply" : "replies"}
        </span>{" "}
        <span className="max-w-28 shrink truncate text-xs sm:max-w-44">
          Resolved by {resolver}
        </span>
      </summary>
      <CommentCard
        comment={first}
        note={
          resolved
            ? `Resolved by ${resolver}`
            : first.parentId && "Reply to an earlier entry"
        }
        extraActions={actions}
        drafts={drafts}
        {...shared}
      />
      <div className="mt-2 empty:hidden">
        <ErrorAlert error={source === "menu" ? toggleError : null} />
      </div>
      <div
        ref={thread}
        className={`ml-3 grid gap-2 border-l pt-2 pl-3 empty:hidden ${replies.length > 0 || replying ? "border-line" : "border-transparent"}`}
      >
        {replies.length > 0 && (
          <ol aria-label={`Replies to ${name}`} className="grid gap-2">
            {replies.map((reply) => (
              <li key={reply.id}>
                <CommentCard comment={reply} drafts={drafts} {...shared} />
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
                data-reply=""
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
        <ErrorAlert error={source === "end" ? toggleError : null} />
      </div>
    </details>
  );
}
