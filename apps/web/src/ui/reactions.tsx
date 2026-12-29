import {
  type ActorId,
  type CommentId,
  type OutcomeUpdate,
  ReactionEmoji,
  type ReactionSummary,
  type SetReaction,
  setCommentReactionRoute,
  setOutcomeUpdateReactionRoute,
  type Timeline,
} from "@resolay/schema";
import {
  type InfiniteData,
  type QueryKey,
  useMutation,
  useMutationState,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Popover, ToggleGroup } from "radix-ui";
import { useState } from "react";
import { api, captureSession, meQuery, timelineQuery } from "../api.ts";
import { useActorNames } from "../names.ts";
import { ErrorAlert } from "./form-alert.tsx";
import { ReactionIcon } from "./icons.tsx";
import { preserveOverlayFocus, trackOverlayFocus } from "./overlay-focus.ts";
import { useOnline } from "./use-online.ts";

export function toggleReaction(
  list: readonly ReactionSummary[],
  { emoji, active }: SetReaction,
  viewer: ActorId,
) {
  const by = new Map(list.map((r) => [r.emoji, r]));
  const ids = (by.get(emoji)?.actorIds ?? []).filter((id) => id !== viewer);
  if (active) ids.push(viewer);
  if (ids.length)
    by.set(emoji, { emoji, count: ids.length, actorIds: ids, reacted: active });
  else by.delete(emoji);
  return ReactionEmoji.options.flatMap((e) => by.get(e) ?? []);
}

export function useReactions(
  target:
    | { id: CommentId; identifier: string }
    | {
        outcomeId: OutcomeUpdate["outcomeId"];
        id: OutcomeUpdate["id"];
        key: QueryKey;
      }
    | null,
  reactions: readonly ReactionSummary[] = [],
  disabledReason?: string,
) {
  const client = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const actorName = useActorNames();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const reason = !useOnline() ? "You're offline" : disabledReason;
  const reactionKey = [
    "reaction",
    target && "identifier" in target ? "comment" : "update",
    target?.id,
  ] as const;
  const key =
    target &&
    ("identifier" in target
      ? timelineQuery(target.identifier).queryKey
      : target.key);
  const pending = useMutationState({
    filters: { mutationKey: reactionKey, status: "pending" },
    select: (mutation) => mutation.state.variables as SetReaction,
  });
  const write = useMutation({
    mutationKey: reactionKey,
    scope: { id: reactionKey.join(":") },
    onMutate: () => {
      setError(null);
      return captureSession(client);
    },
    onError: (failure, _, session) => {
      if (session?.isCurrent()) setError(failure);
    },
    mutationFn: async (
      body: SetReaction,
    ): Promise<{ reactions?: ReactionSummary[] | undefined }> =>
      !target
        ? { reactions: [] }
        : "identifier" in target
          ? api.request(setCommentReactionRoute, {
              params: { id: target.id },
              body,
            })
          : api.request(setOutcomeUpdateReactionRoute, {
              params: { id: target.outcomeId, updateId: target.id },
              body,
            }),
    onSuccess: ({ reactions: saved = [] }, _, session) => {
      if (!session?.isCurrent() || !target || !key) return;
      setError(null);
      const filter = { queryKey: key, exact: true };
      const reading = client.isFetching(filter) > 0;
      void client.cancelQueries(filter);
      const set = <T extends { id: string }>(x: T): T =>
        x.id === target.id ? { ...x, reactions: saved } : x;
      if ("identifier" in target)
        client.setQueryData<Timeline>(
          key,
          (p) =>
            p && {
              ...p,
              data: p.data.map((i) =>
                i.kind === "comment"
                  ? { ...i, comment: set(i.comment) }
                  : i.handoff
                    ? { ...i, handoff: set(i.handoff) }
                    : i,
              ),
            },
        );
      else
        client.setQueryData<InfiniteData<{ data: OutcomeUpdate[] }>>(
          key,
          (p) =>
            p && {
              ...p,
              pages: p.pages.map((pg) => ({ ...pg, data: pg.data.map(set) })),
            },
        );
      if (reading) void client.invalidateQueries(filter);
    },
  });
  const shown = pending.reduce(
    (current, change) => toggleReaction(current, change, me.id),
    reactions,
  );
  const active = shown.filter((r) => r.reacted).map((r) => r.emoji);
  const toggle = (emoji: ReactionEmoji) => {
    if (!reason && target)
      write.mutate({ emoji, active: !active.includes(emoji) });
  };
  if (!target) return { trigger: null, bar: null };
  const gated = {
    "aria-disabled": Boolean(reason) || undefined,
    "aria-description": reason,
  };
  const who = (ids: readonly ActorId[]) =>
    ids.map((id) => actorName(id)).join(", ");
  const trigger = (
    <Popover.Root
      open={open && !reason}
      onOpenChange={(next) => setOpen(next && !reason)}
    >
      <Popover.Trigger
        aria-label="Add reaction"
        title={reason ?? "Add reaction"}
        {...gated}
        className={`grid size-8 shrink-0 place-items-center rounded-md text-ink-muted any-pointer-coarse:size-11 ${reason ? "cursor-not-allowed opacity-50" : "hover:bg-hover hover:text-ink"}`}
      >
        <ReactionIcon />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={trackOverlayFocus}
          align="end"
          sideOffset={4}
          collisionPadding={8}
          aria-label="Add reaction"
          onCloseAutoFocus={preserveOverlayFocus}
          className="z-50 max-w-[calc(100vw-1rem)] rounded-lg border border-line bg-surface p-1 shadow-lg"
        >
          <ToggleGroup.Root
            type="multiple"
            orientation="horizontal"
            loop
            value={active}
            className="flex items-center gap-1"
          >
            {ReactionEmoji.options.map((emoji) => (
              <ToggleGroup.Item
                key={emoji}
                value={emoji}
                onClick={() => {
                  setOpen(false);
                  toggle(emoji);
                }}
                className="grid size-8 shrink-0 place-items-center rounded-md text-base leading-none hover:bg-hover data-[state=on]:bg-tint any-pointer-coarse:size-11"
              >
                {emoji}
              </ToggleGroup.Item>
            ))}
          </ToggleGroup.Root>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
  const bar =
    !shown.length && !write.error ? null : (
      <div className="mt-2 flex flex-wrap items-center gap-1.5 [&>[role=alert]]:basis-full">
        {shown.map(({ emoji, count, actorIds, reacted }) => (
          <button
            key={emoji}
            type="button"
            aria-pressed={reacted}
            aria-label={`${emoji} ${count}, ${who(actorIds)}`}
            title={who(actorIds)}
            {...gated}
            onClick={() => toggle(emoji)}
            className={`inline-flex min-h-7 items-center gap-1 rounded-full border px-2 py-0.5 text-xs tabular-nums transition-colors any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11 any-pointer-coarse:justify-center any-pointer-coarse:px-2.5 ${reacted ? "border-accent-text/40 bg-tint text-accent-text" : "border-line bg-surface text-ink"} ${reason ? "cursor-not-allowed" : "hover:bg-hover"}`}
          >
            <span aria-hidden>{`${emoji} ${count}`}</span>
          </button>
        ))}
        <ErrorAlert error={error} />
      </div>
    );
  return { trigger, bar };
}
