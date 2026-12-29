import {
  CreateOutcomeUpdate,
  createOutcomeUpdateRoute,
  deleteOutcomeUpdateRoute,
  editOutcomeUpdateRoute,
  listOutcomeUpdatesRoute,
  type OutcomeHealth,
  type OutcomeId,
  type OutcomeUpdate,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  type InfiniteData,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  api,
  captureSession,
  invalidateOutcomeProgress,
  savedReads,
} from "../api.ts";
import { calendarDay } from "../due.ts";
import { useCommandHost } from "../shell/command-host.tsx";
import { uniqueById } from "../task-list.ts";
import { md } from "../task-report.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown, useWorkspaceMentionSource } from "../ui/markdown.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  useWriteTrigger,
} from "../ui/menu.tsx";
import { useReactions } from "../ui/reactions.tsx";
import { useOnline } from "../ui/use-online.ts";
import { When } from "../ui/when.tsx";

export const healthLabels: Record<OutcomeHealth, string> = {
  onTrack: "On track",
  atRisk: "At risk",
  offTrack: "Off track",
};

export function updateMarkdown(projectName: string, update: OutcomeUpdate) {
  const date = calendarDay(new Date(update.createdAt));
  return `## ${md(projectName)} · ${healthLabels[update.health]} · ${date}\n\n${update.body}`;
}

type Action =
  | { kind: "post"; key: string; health: OutcomeHealth | undefined }
  | { kind: "edit" | "delete"; update: OutcomeUpdate };

const headingId = "project-updates-heading";
const rowId = (id: OutcomeUpdate["id"]) => `project-update-${id}`;
const triggerId = (update?: OutcomeUpdate) =>
  update ? `${rowId(update.id)}-actions` : "write-project-update";
const feedback = {
  post: ["Write update", "Post update", "Update posted."],
  edit: ["Edit update", "Save changes", "Update saved."],
  delete: ["Delete this update?", "Delete update", "Update deleted."],
} as const;

export function OutcomeUpdates({
  id,
  projectName,
  viewer,
  editable,
  managesLead,
}: {
  id: OutcomeId;
  projectName: string;
  viewer: OutcomeUpdate["authorId"];
  editable: boolean;
  managesLead: boolean;
}) {
  const online = useOnline();
  const writeTrigger = useWriteTrigger();
  const { announce } = useCommandHost();
  const client = useQueryClient();
  const [earlier, setEarlier] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState("");
  const queryKey = ["outcome-updates", viewer, id];
  const list = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const session = captureSession(client);
      try {
        const next = await api.request(listOutcomeUpdatesRoute, {
          params: { id },
          query: { limit: 20, cursor: pageParam },
          signal,
        });
        if (!savedReads.has(signal)) return next;
        const shown = client.getQueryData<InfiniteData<typeof next>>(queryKey);
        return shown?.pages[shown.pageParams.indexOf(pageParam)] ?? next;
      } catch (error) {
        if (
          !signal.aborted &&
          (isProblem(error, "not-found") || isProblem(error, "forbidden"))
        )
          invalidateOutcomeProgress(client, session, id);
        throw error;
      }
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  });
  const rows = uniqueById(list.data?.pages.flatMap((page) => page.data) ?? []);
  const { hash } = useLocation();
  const targetId = hash.startsWith("project-update-") ? hash.slice(15) : null;
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!targetId || focused.current === hash) return;
    if (rows.length > 0 && rows[0]?.id !== targetId && !earlier)
      return setEarlier(true);
    if (!rows.some((row) => row.id === targetId)) {
      if (
        list.data &&
        list.hasNextPage &&
        !list.isFetchingNextPage &&
        !list.isFetchNextPageError
      )
        void list.fetchNextPage({ cancelRefetch: false });
      return;
    }
    const target = document.getElementById(hash);
    if (!target) return;
    focused.current = hash;
    target.scrollIntoView({ block: "center" });
    target.focus({ preventScroll: true });
  });
  const visible = earlier ? rows : rows.slice(0, 1);
  const denied =
    isProblem(list.error, "not-found") || isProblem(list.error, "forbidden");
  const pagingError = list.isFetchNextPageError && !denied;
  const open = (next: Action) => {
    setNotice("");
    setAction(next);
  };
  const copy = (update: OutcomeUpdate) =>
    void navigator.clipboard
      .writeText(updateMarkdown(projectName, update))
      .then(
        () => {
          setNotice("Copied update as Markdown.");
          announce("Copied update as Markdown.", true);
        },
        () => {
          setNotice("Could not copy update.");
          announce("Could not copy update.", true);
        },
      );
  return (
    <section id="project-updates" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} tabIndex={-1} className="font-semibold">
          Updates
        </h2>
        {editable && !denied && (
          <Button
            {...writeTrigger}
            id={triggerId()}
            disabled={online && list.isPending}
            onClick={() =>
              open({
                kind: "post",
                key: idempotencyKey(),
                health: rows[0]?.health,
              })
            }
          >
            Write update
          </Button>
        )}
      </div>
      <p role="status" className="sr-only">
        {notice}
      </p>
      {!online && list.isError && !pagingError ? (
        <p className="mt-2 text-ink-muted">
          Connect to the internet to see project updates.
        </p>
      ) : list.isError && !pagingError ? (
        <FormAlert>
          Project updates could not load.{" "}
          <Button onClick={() => void list.refetch()}>Try again</Button>
        </FormAlert>
      ) : !list.data ? (
        <LoadingRows />
      ) : rows.length === 0 ? (
        <p className="mt-2 text-ink-muted">No updates yet.</p>
      ) : (
        <>
          {visible.map((update, index) => (
            <Fragment key={update.id}>
              <UpdateRow
                update={update}
                queryKey={queryKey}
                editable={editable}
                author={editable && update.authorId === viewer}
                manager={editable && managesLead}
                online={online}
                open={open}
                copy={copy}
              />
              {index === 0 && (rows.length > 1 || list.hasNextPage) && (
                <Button
                  className="mt-2"
                  aria-expanded={earlier}
                  onClick={() => setEarlier(!earlier)}
                >
                  Earlier updates
                </Button>
              )}
            </Fragment>
          ))}
          {earlier && pagingError && (
            <FormAlert>Earlier updates could not load.</FormAlert>
          )}
          {earlier && list.hasNextPage && (
            <Button
              className="mt-2"
              aria-disabled={list.isFetching}
              onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
            >
              {pagingError ? "Try again" : "Load more"}
            </Button>
          )}
        </>
      )}
      {action && (
        <UpdateDialog
          id={id}
          action={action}
          editable={editable && !denied}
          close={() => setAction(null)}
          refresh={async () => {
            await client.cancelQueries({ queryKey, exact: true });
            const result = await list.refetch();
            return result.isSuccess
              ? result.data.pages.flatMap((page) => page.data)
              : [];
          }}
          saved={(update, latest) => {
            setNotice(feedback[action.kind][2]);
            const target =
              action.kind === "delete"
                ? rows[rows.findIndex((row) => row.id === action.update.id) + 1]
                : update;
            if (target && latest && target.id !== latest.id) setEarlier(true);
            return action.kind === "edit"
              ? triggerId(action.update)
              : target && rowId(target.id);
          }}
        />
      )}
    </section>
  );
}

function UpdateRow({
  update,
  queryKey,
  editable,
  author,
  manager,
  online,
  open,
  copy,
}: {
  update: OutcomeUpdate;
  queryKey: QueryKey;
  editable: boolean;
  author: boolean;
  manager: boolean;
  online: boolean;
  open: (action: Action) => void;
  copy: (update: OutcomeUpdate) => void;
}) {
  const id = rowId(update.id);
  const reactions = useReactions(
    { outcomeId: update.outcomeId, id: update.id, key: queryKey },
    update.reactions,
    editable ? undefined : "This project is archived",
  );
  return (
    <article
      id={id}
      tabIndex={-1}
      aria-labelledby={`${id}-health`}
      className="mt-2 min-w-0 rounded-lg border border-line p-3"
    >
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong id={`${id}-health`}>{healthLabels[update.health]}</strong>
        <span className="wrap-anywhere text-sm">
          <ActorName id={update.authorId} />
        </span>
        <When at={update.createdAt} />
        {update.editedAt && <small>Edited</small>}
        <Menu>
          <MenuTrigger asChild>
            <Button
              id={triggerId(update)}
              variant="ghost"
              className="ml-auto any-pointer-coarse:size-11 any-pointer-coarse:px-0"
              aria-label="Update actions"
            >
              ⋯
            </Button>
          </MenuTrigger>
          <MenuContent align="end">
            {author && (
              <MenuItem
                disabled={!online}
                onSelect={() => open({ kind: "edit", update })}
              >
                Edit update
              </MenuItem>
            )}
            <MenuItem onSelect={() => copy(update)}>Copy as Markdown</MenuItem>
            {(author || manager) && (
              <MenuItem
                disabled={!online}
                onSelect={() => open({ kind: "delete", update })}
              >
                Delete update
              </MenuItem>
            )}
          </MenuContent>
        </Menu>
        {reactions.trigger}
      </div>
      <Markdown source={update.body} />
      {reactions.bar}
    </article>
  );
}

function UpdateDialog({
  id,
  action,
  editable,
  close,
  refresh,
  saved,
}: {
  id: OutcomeId;
  action: Action;
  editable: boolean;
  close: () => void;
  refresh: () => Promise<OutcomeUpdate[]>;
  saved: (update?: OutcomeUpdate, latest?: OutcomeUpdate) => string | undefined;
}) {
  const client = useQueryClient();
  const online = useOnline();
  const mentions = useWorkspaceMentionSource();
  const form = useRef<HTMLFormElement>(null);
  const after = useRef<string | null>(null);
  const initial = action.kind === "post" ? undefined : action.update;
  const health =
    (action.kind === "post" ? action.health : initial?.health) ?? "";
  const [current, setCurrent] = useState(initial);
  const latest = useRef<OutcomeUpdate | undefined>(undefined);
  const [blank, setBlank] = useState(false);
  const readCurrent = async () => {
    const matches = (row: OutcomeUpdate) => row.id === initial?.id;
    const current = (await refresh()).find(matches);
    if (current) return current;
    const all = await api
      .requestAll(listOutcomeUpdatesRoute, {
        params: { id },
        query: { limit: 200 },
      })
      .catch(() => []);
    return all.find(matches);
  };
  const deleting = action.kind === "delete";
  const write = useMutation({
    onMutate: () => captureSession(client),
    mutationFn: async (body?: CreateOutcomeUpdate) => {
      const params = { id };
      if (action.kind === "post" && body)
        return api.request(createOutcomeUpdateRoute, {
          params,
          body,
          headers: { "idempotency-key": action.key },
        });
      if (action.kind === "post") throw new Error("Enter an update.");
      const version = current?.version ?? (await readCurrent())?.version;
      if (version === undefined)
        throw new Error("This update could not be reloaded.");
      const request = {
        params: { id, updateId: action.update.id },
        headers: { "if-match": `"${version}"` },
      };
      return deleting
        ? api.request(deleteOutcomeUpdateRoute, request)
        : api.request(editOutcomeUpdateRoute, { ...request, body: body ?? {} });
    },
    onSuccess: async (_, __, session) => {
      if (!session?.isCurrent()) return;
      invalidateOutcomeProgress(client, session, id);
      if (deleting)
        void client.invalidateQueries({
          queryKey: ["notifications", "outcome-notices"],
        });
      [latest.current] = await refresh();
    },
    onError: async (error, _, session) => {
      if (!session?.isCurrent()) return;
      if (isProblem(error, "precondition-failed")) {
        setCurrent(await readCurrent());
      } else {
        if (
          isProblem(error, "not-found") ||
          isProblem(error, "outcome-archived")
        )
          invalidateOutcomeProgress(client, session, id);
        if (navigator.onLine) await refresh();
      }
    },
  });
  const blocked = write.isPending || !online || !editable;
  const stayOpenWhileSaving = (event: Event) => {
    if (write.isPending) event.preventDefault();
  };
  const dismiss = () => {
    if (write.isPending) return;
    if (deleting) return close();
    const fields = new FormData(form.current ?? undefined);
    const unchanged =
      (fields.get("health") ?? "") === health &&
      fields.get("body") === (initial?.body ?? "");
    const prompt = initial ? "Discard changes?" : "Discard this update?";
    if (unchanged || window.confirm(prompt)) close();
  };
  return (
    <Dialog open onOpenChange={dismiss}>
      <DialogContent
        title={feedback[action.kind][0]}
        {...(!deleting && {
          description:
            "Everyone who can open this project can read this, also people who join later.",
        })}
        onEscapeKeyDown={stayOpenWhileSaving}
        onInteractOutside={stayOpenWhileSaving}
        onCloseAutoFocus={(event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          const target = document.getElementById(
            after.current ?? triggerId(initial),
          );
          (target ?? document.getElementById(headingId))?.focus();
        }}
      >
        <form
          ref={form}
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (blocked) return;
            const fields = new FormData(event.currentTarget);
            const parsed = CreateOutcomeUpdate.safeParse({
              health: fields.get("health"),
              body: fields.get("body"),
            });
            setBlank(!deleting && !parsed.success);
            if (!deleting && !parsed.success) return;
            write.mutate(parsed.data, {
              onSuccess: (update) => {
                after.current = saved(update, latest.current) ?? "";
                close();
              },
            });
          }}
        >
          {!deleting && (
            <>
              <SelectField
                label="Health"
                name="health"
                required
                disabled={write.isPending}
                defaultValue={health}
              >
                <option value="" disabled>
                  Choose health
                </option>
                {Object.entries(healthLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </SelectField>
              <MarkdownField
                label="Update"
                name="body"
                hint="What changed? What do you need from others?"
                defaultValue={initial?.body ?? ""}
                readOnly={write.isPending}
                mentions={mentions}
              />
            </>
          )}
          {blank && <FormAlert>Enter an update.</FormAlert>}
          {isProblem(write.error, "precondition-failed") ? (
            <>
              <FormAlert>
                This update changed. Review it and try again.
              </FormAlert>
              {current && (
                <details>
                  <summary>Current update</summary>
                  <p>{healthLabels[current.health]}</p>
                  <Markdown source={current.body} />
                </details>
              )}
            </>
          ) : (
            <ErrorAlert error={write.error} />
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={dismiss} disabled={write.isPending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" aria-disabled={blocked}>
              {feedback[action.kind][1]}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
