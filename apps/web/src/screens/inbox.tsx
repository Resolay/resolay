import {
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  type InboxTab,
  type Notification,
  type NotificationId,
  type NotificationsUpTo,
  type OutcomeNoticeId,
  readAllNotificationsRoute,
  readAllOutcomeNoticesRoute,
  restoreNotificationRoute,
  type TaskId,
  type UpdateNotification,
  updateNotificationRoute,
  updateOutcomeNoticeRoute,
} from "@resolay/schema";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Link,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import {
  createContext,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useContext,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  api,
  editInbox,
  editOutcomeNotices,
  enqueueInbox,
  type InboxEdit,
  inboxQuery,
  inboxScope,
  offlineMessage,
  outcomeNoticesQuery,
  refreshInbox,
  trackInboxWrite,
} from "../api.ts";
import { textOf } from "../forms.ts";
import {
  canReadAllNotices,
  everyItemHasATab,
  firstWakeAt,
  type InboxCommand,
  type InboxEntry,
  inboxCommandOf,
  inboxSentence,
  isLatestUndo,
  localDateTimeInput,
  mergeInbox,
  newestShownId,
  noticeHash,
  noticeRowId,
  noticeSentence,
  noticeTabOf,
  type OutcomeNotice,
  snoozeChoices,
  snoozeChoiceTime,
  taskHref,
  unreadCountOf,
} from "../inbox.ts";
import { problemMessage } from "../problem-message.ts";
import {
  confirmedPerson,
  currentSession,
  onSessionChange,
} from "../session-tabs.ts";
import { focusPageHeading, watchFocus } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import { insideKeyOwner, singleKeyShortcutsOn } from "../shell-keys.ts";
import { type UndoChange, undoOf, type Written } from "../task-undo.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { CheckChoice, DisplayTrigger } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import {
  DueIcon,
  NotificationIcon,
  OutcomeIcon,
  WaitingIcon,
} from "../ui/icons.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { rows } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useOnline } from "../ui/use-online.ts";
import { linkTo, saveRow, useReturnFocus } from "../ui/use-return-focus.ts";
import { useRowNavigation, useRowOrder } from "../ui/use-row-navigation.ts";
import { ShortWhen, When } from "../ui/when.tsx";
import { healthLabels } from "./outcome-updates.tsx";

export type Undo = {
  done: string;
  undoLabel?: string;
  failure?: string;
  task?: { identifier: string };
  archivedTask?: TaskId | undefined;
  paths: string[];
  request: () => Promise<unknown>;
  sent?: boolean;
  onlineOnly?: boolean;
  problem?: string | null;
  waiting?: "pending" | "refused" | undefined;
  replaces?: boolean;
  scope?: string;
};

type Opened = { id: NotificationId; tab: InboxTab; showSnoozed?: boolean };

declare module "@tanstack/react-router" {
  interface HistoryState {
    opened?: Opened & { from?: string | undefined };
  }
}

type Restore = {
  identifier: string;
  ready: () => boolean;
  hasFocus: () => boolean;
  clear: () => void;
};
type Notice = ReturnType<typeof useInboxUndo>["context"];
export const UndoNotice = createContext<Notice | null>(null);
type Change = {
  send: () => Promise<unknown>;
  undo?: Undo;
  settle?: ReturnType<typeof editInbox>;
  focusStayed: () => boolean;
};
type ArchiveTarget = { id: NotificationId; task: { identifier: string } };

const giveBackArchiveFailed =
  "Task given back. The notification could not be archived.";

export function useInboxChanges(
  onDone?: (undo: Undo, focusStayed: () => boolean) => void | Promise<void>,
) {
  const notice = useContext(UndoNotice);
  const queryClient = useQueryClient();
  const [error, setError] = useState<Error | null>(null);
  const change = useMutation({
    mutationFn: ({ send }: Change) => send(),
    onMutate: () => onDone,
    onSettled: async (
      answer,
      error,
      { undo, settle, focusStayed },
      advance,
    ) => {
      const changed = error === null && answer !== null;
      settle?.(changed);
      if (error) setError(undo?.failure ? new Error(undo.failure) : error);
      trackInboxWrite(queryClient, -1);
      const refreshed = refreshInbox(queryClient, true);
      if (advance) await refreshed;
      if (undo) notice?.show(undo, changed);
      if (undo && changed && !undo.sent) await advance?.(undo, focusStayed);
    },
  });
  const sendWith = (
    request: Change["send"],
    settle?: ReturnType<typeof editInbox>,
    undo?: Undo,
    target?: string,
  ) => {
    if (trackInboxWrite(queryClient, 1)) setError(null);
    const run = () =>
      enqueueInbox(queryClient, target, async () => {
        let ok = false;
        try {
          const answer = await request();
          ok = answer !== null;
          return answer;
        } finally {
          if (undo) undo.waiting = ok ? undefined : "refused";
        }
      });
    if (undo) {
      const takeBack = undo.request;
      undo.request = () =>
        enqueueInbox(queryClient, target, () =>
          undo.waiting === "refused" ? Promise.resolve() : takeBack(),
        );
      notice?.start(undo);
    }
    change.mutate({
      send: run,
      ...(undo && { undo }),
      ...(settle && { settle }),
      focusStayed: watchFocus(),
    });
  };
  const send = (
    request: Change["send"],
    edit: InboxEdit,
    undo?: Undo,
    target?: string,
  ) =>
    sendWith(
      request,
      onDone ? undefined : editInbox(queryClient, edit),
      undo,
      target,
    );
  const update = (id: NotificationId, body: UpdateNotification) =>
    api.request(updateNotificationRoute, { params: { id }, body });
  const updateNotice = (
    id: OutcomeNoticeId,
    body: { read?: boolean; archived?: boolean },
  ) => api.request(updateOutcomeNoticeRoute, { params: { id }, body });
  const sendArchive = (id: NotificationId, undo: Undo, target: string) => {
    const remove: InboxEdit = (items) => items.filter((item) => item.id !== id);
    const session = currentSession();
    const onSaved = (saved: boolean) => {
      if (saved && !undo.sent && session === currentSession() && !session.ended)
        editInbox(queryClient, remove)(true);
    };
    sendWith(
      () => api.request(archiveNotificationRoute, { params: { id } }),
      onDone ? onSaved : editInbox(queryClient, remove),
      undo,
      target,
    );
  };
  const through = ({ upToId, inboxTab }: NotificationsUpTo) => {
    const items = queryClient.getQueryData(inboxQuery.queryKey) ?? [];
    const start = items.findIndex(({ id }) => id === upToId);
    const ids = new Set(
      start === -1 ? [] : items.slice(start).map(({ id }) => id),
    );
    return (item: Notification) =>
      ids.has(item.id) &&
      item.snoozedUntilAt === null &&
      (inboxTab === undefined || item.inboxTab === inboxTab);
  };
  const setRead =
    <T extends { readAt: string | null }>(
      match: (item: T) => boolean,
      readAt: string | null,
      onlyUnread = false,
    ) =>
    (items: T[]) =>
      items.map((i) =>
        match(i) && (!onlyUnread || i.readAt === null) ? { ...i, readAt } : i,
      );
  return {
    error,
    pending: change.isPending,
    markRead: (id: NotificationId, read: boolean, identifier: string) =>
      send(
        () => update(id, { read }),
        setRead((i) => i.id === id, read ? new Date().toISOString() : null),
        undefined,
        `task:${identifier}`,
      ),
    markNoticeRead: (id: OutcomeNoticeId, read: boolean) =>
      sendWith(
        () => updateNotice(id, { read }),
        onDone
          ? undefined
          : editOutcomeNotices(
              queryClient,
              setRead(
                (i) => i.id === id,
                read ? new Date().toISOString() : null,
              ),
            ),
        undefined,
        `notice:${id}`,
      ),
    snooze: (
      { id, task, snoozedUntilAt }: Notification,
      until: string | null,
    ) => {
      const undo = {
        done: `${until === null ? "Unsnoozed" : "Snoozed"} ${task.identifier}`,
        task,
        paths: ["/inbox"],
        request: () => update(id, { snoozedUntilAt }),
      };
      send(
        () => update(id, { snoozedUntilAt: until }),
        (items) =>
          items.map((item) =>
            item.id === id ? { ...item, snoozedUntilAt: until } : item,
          ),
        undo,
        `task:${task.identifier}`,
      );
    },
    archive: ({ id, task }: ArchiveTarget, givenBack = false) =>
      sendArchive(
        id,
        {
          done: `${givenBack ? "Task given back. " : ""}Notification archived · ${task.identifier}`,
          ...(givenBack && {
            undoLabel: "Undo notification archive",
            failure: giveBackArchiveFailed,
          }),
          task,
          paths: ["/inbox"],
          request: () =>
            api.request(restoreNotificationRoute, { params: { id } }),
        },
        `task:${task.identifier}`,
      ),
    archiveNotice: (item: OutcomeNotice) =>
      sendWith(
        () => updateNotice(item.id, { archived: true }),
        onDone
          ? undefined
          : editOutcomeNotices(queryClient, (items) =>
              items.filter((each) => each.id !== item.id),
            ),
        {
          done: `Notification archived · ${item.outcome.name}`,
          task: { identifier: noticeRowId(item) },
          paths: ["/inbox"],
          request: () => updateNotice(item.id, { archived: false }),
        },
        `notice:${item.id}`,
      ),
    readAll: (
      upToId: NotificationId | null,
      inboxTab: InboxTab | undefined,
      notices: readonly OutcomeNotice[],
    ) => {
      const body = upToId ? { upToId, inboxTab } : null;
      const eligible = body ? through(body) : null;
      const ids = new Set(notices.map(({ id }) => id));
      const readAt = new Date().toISOString();
      const first = notices[0];
      const all = queryClient.getQueryData(outcomeNoticesQuery.queryKey) ?? [];
      const batch = first && canReadAllNotices(inboxTab, all, first);
      const t =
        !onDone && eligible
          ? editInbox(queryClient, setRead(eligible, readAt, true))
          : undefined;
      const n =
        !onDone && ids.size
          ? editOutcomeNotices(
              queryClient,
              setRead((i) => ids.has(i.id), readAt, true),
            )
          : undefined;
      sendWith(
        () =>
          Promise.all([
            body && api.request(readAllNotificationsRoute, { body }),
            first &&
              (batch
                ? api.request(readAllOutcomeNoticesRoute, {
                    body: { through: first.id },
                  })
                : Promise.all(
                    notices.map(({ id }) => updateNotice(id, { read: true })),
                  )),
          ]),
        (saved) => {
          t?.(saved);
          n?.(saved);
        },
      );
    },
    archiveRead: (
      upToId: NotificationId | null,
      inboxTab: InboxTab | undefined,
      notices: readonly OutcomeNotice[],
    ) => {
      const body = upToId ? { upToId, inboxTab } : null;
      const eligible = body ? through(body) : null;
      const ids = new Set(notices.map(({ id }) => id));
      let id: NotificationId | undefined;
      const archivedNotices: OutcomeNoticeId[] = [];
      const t =
        !onDone && eligible
          ? editInbox(queryClient, (items) =>
              items.filter((item) => !eligible(item) || item.readAt === null),
            )
          : undefined;
      const n =
        !onDone && ids.size
          ? editOutcomeNotices(queryClient, (items) =>
              items.filter((each) => !ids.has(each.id)),
            )
          : undefined;
      sendWith(
        async () => {
          let failed: unknown;
          await Promise.all([
            body &&
              api
                .request(archiveReadNotificationsRoute, {
                  body,
                  query: { returnId: "true" },
                })
                .then(
                  (value) => {
                    id = value;
                  },
                  (reason: unknown) => {
                    failed = reason;
                  },
                ),
            ...notices.map((each) =>
              updateNotice(each.id, { archived: true }).then(
                () => {
                  archivedNotices.push(each.id);
                },
                (reason: unknown) => {
                  failed ??= reason;
                },
              ),
            ),
          ]);
          if (id === undefined && archivedNotices.length === 0) {
            if (failed !== undefined) throw failed;
            return null;
          }
          if (failed !== undefined)
            setError(
              failed instanceof Error ? failed : new Error(String(failed)),
            );
          return true;
        },
        () => {
          t?.(id !== undefined);
          const allNotices = archivedNotices.length === notices.length;
          n?.(allNotices);
          if (!allNotices && archivedNotices.length > 0) {
            const done = new Set(archivedNotices);
            editOutcomeNotices(queryClient, (items) =>
              items.filter((each) => !done.has(each.id)),
            )(true);
          }
        },
        {
          done: "Archived read notifications",
          paths: ["/inbox"],
          request: () =>
            Promise.all([
              id !== undefined &&
                api.request(restoreNotificationRoute, {
                  params: { id },
                  query: { archivedTogether: "true" },
                }),
              ...archivedNotices.map((noticeId) =>
                updateNotice(noticeId, { archived: false }),
              ),
            ]),
        },
      );
    },
  };
}

const longestTimeoutMs = 2_147_483_647;

function useReloadWhenASnoozeEnds(wakeAt: number | null) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (wakeAt === null) return;
    const timer = setTimeout(
      () => void queryClient.invalidateQueries({ queryKey: ["notifications"] }),
      Math.min(Math.max(wakeAt - Date.now(), 0), longestTimeoutMs),
    );
    return () => clearTimeout(timer);
  }, [wakeAt, queryClient]);
}

export function useSnoozed(enabled: boolean) {
  const { data = [] } = useQuery({ ...inboxQuery, enabled });
  useReloadWhenASnoozeEnds(enabled ? firstWakeAt(data) : null);
  return new Map(
    data.map(({ task, snoozedUntilAt }) => [task.id, snoozedUntilAt ?? ""]),
  );
}

function useKeyDown(handle: (event: KeyboardEvent) => void) {
  const onKeyDown = useEffectEvent(handle);
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}

type Focused = {
  entry: InboxEntry;
  row: HTMLElement;
  neighbor: HTMLElement | null;
};

const entryHrefId = (entry: InboxEntry) =>
  entry.kind === "task" ? entry.item.task.identifier : noticeRowId(entry.item);

function focusAfterLeaving(neighbor: HTMLElement | null) {
  const next =
    neighbor ??
    document.querySelector<HTMLElement>('main [aria-current="page"]');
  if (next !== null) next.focus();
  else focusPageHeading();
}

const inboxTabs = [
  {
    tab: "priority",
    label: "Priority",
    search: {},
    empty: "Nothing needs you",
    lists: "Assignments, hand-offs, mentions and failed checks show up here.",
  },
  {
    tab: "other",
    label: "Other",
    search: { tab: "other" },
    empty: "No other notifications",
    lists: "Other activity on tasks you're subscribed to shows up here.",
  },
] as const;

const wholeInbox = {
  empty: "No notifications",
  lists: "Activity on tasks you're subscribed to shows up here.",
};

export function showRow(link: HTMLElement) {
  for (const part of [link.closest("li"), link])
    part?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function useRestoredRow(listRef: RefObject<HTMLElement | null>) {
  const restored = useContext(UndoNotice)?.restored;
  useEffect(() => {
    if (!restored) return;
    const target =
      restored.ready() &&
      listRef.current?.querySelector<HTMLElement>(
        `[data-row]${linkTo(restored.identifier)}`,
      );
    if (target == null) return;
    restored.clear();
    if (target) target.focus();
    const row = document.activeElement as HTMLElement;
    if (told && restored.hasFocus() && listRef.current?.contains(row))
      showRow(row);
  });
}

export function InboxScreen({ tab }: { tab: InboxTab }) {
  const [showSnoozed, setShowSnoozed] = useState(false);
  const online = useOnline();
  const { data: everyGroup } = useSuspenseQuery(inboxQuery);
  const notices = useQuery(outcomeNoticesQuery);
  const everyNotice = notices.data ?? [];
  const inboxTab = everyItemHasATab(everyGroup) ? tab : undefined;
  const visibleTasks = everyGroup.filter(
    (item) =>
      (showSnoozed || item.snoozedUntilAt === null) &&
      (inboxTab === undefined || item.inboxTab === inboxTab),
  );
  const visibleNotices = everyNotice.filter(
    (item) => inboxTab === undefined || noticeTabOf(item) === inboxTab,
  );
  const visible = mergeInbox(visibleTasks, visibleNotices);
  const [events, groups] = useRowOrder([{ key: tab, rows: visible }], {
    showSnoozed,
  });
  const items = groups[0]?.rows ?? visible;
  const unreadInOther = unreadCountOf("other", everyGroup, everyNotice);
  const otherTab = useRef<HTMLAnchorElement>(null);
  const view = inboxTabs.find((each) => each.tab === inboxTab) ?? wholeInbox;
  const listRef = useRowNavigation<HTMLUListElement>();
  const list = { ...events, ref: listRef };
  const rememberOpened = useReturnFocus(listRef, true);
  useRestoredRow(listRef);
  const inbox = useInboxChanges();
  useReloadWhenASnoozeEnds(firstWakeAt(everyGroup));
  const [snoozing, setSnoozing] = useState<{
    item: Notification;
    neighbor: HTMLElement | null;
  } | null>(null);
  const focusAfterSnooze = useRef<HTMLElement | null>(null);

  function focusedRow(): Focused | null {
    const shown = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [],
    );
    const active = document.activeElement;
    const index = active instanceof HTMLElement ? shown.indexOf(active) : -1;
    const entry = items[index];
    const row = shown[index];
    if (entry === undefined || row === undefined) return null;
    return {
      entry,
      row,
      neighbor: shown[index + 1] ?? shown[index - 1] ?? null,
    };
  }

  const shownTasks = items.flatMap((entry) =>
    entry.kind === "task" ? [entry.item] : [],
  );
  const shownNotices = items.flatMap((entry) =>
    entry.kind === "notice" ? [entry.item] : [],
  );
  const upToId = newestShownId(shownTasks);
  const awake = shownTasks.filter(
    ({ snoozedUntilAt }) => snoozedUntilAt === null,
  );
  const unreadNotices = shownNotices.filter(({ readAt }) => readAt === null);
  const readNotices = shownNotices.filter(({ readAt }) => readAt !== null);
  const canRead =
    awake.some(({ readAt }) => readAt === null) || unreadNotices.length > 0;
  const read = awake.filter(({ readAt }) => readAt !== null);

  const commands: Record<InboxCommand, (focused: Focused | null) => void> = {
    toggleRead: (focused) => {
      if (focused === null) return;
      if (focused.entry.kind === "task") {
        inbox.markRead(
          focused.entry.item.id,
          focused.entry.item.readAt === null,
          focused.entry.item.task.identifier,
        );
      } else {
        inbox.markNoticeRead(
          focused.entry.item.id,
          focused.entry.item.readAt === null,
        );
      }
    },
    readAll: () => {
      if (upToId !== null || unreadNotices.length > 0)
        inbox.readAll(upToId, inboxTab, unreadNotices);
    },
    snooze: (focused) => {
      if (focused === null || focused.entry.kind !== "task") return;
      focusAfterSnooze.current = focused.row;
      setSnoozing({ item: focused.entry.item, neighbor: focused.neighbor });
    },
    archive: (focused) => {
      if (focused === null) return;
      focusAfterLeaving(focused.neighbor);
      if (focused.entry.kind === "task") inbox.archive(focused.entry.item);
      else inbox.archiveNotice(focused.entry.item);
    },
    archiveRead: (focused) => {
      if (upToId === null && readNotices.length === 0) return;
      const stays = (entry: InboxEntry) =>
        entry.item.readAt === null ||
        (entry.kind === "task" && entry.item.snoozedUntilAt !== null);
      if (focused !== null && !stays(focused.entry)) {
        const index = items.indexOf(focused.entry);
        const next =
          items.slice(index + 1).find(stays) ??
          items.slice(0, index).findLast(stays);
        focusAfterLeaving(
          next
            ? (listRef.current?.querySelector<HTMLElement>(
                `[data-row]${linkTo(entryHrefId(next))}`,
              ) ?? null)
            : null,
        );
      }
      inbox.archiveRead(upToId, inboxTab, readNotices);
    },
  };

  const actions = [
    ["readAll", "Mark all as read", "Alt+U", "Alt+U", canRead],
    [
      "archiveRead",
      "Archive read",
      "Shift+Backspace",
      "Shift+Backspace Shift+Delete",
      read.length > 0 || readNotices.length > 0,
    ],
  ] as const;

  useKeyDown((event) => {
    const command = inboxCommandOf(event);
    if (command === null) return;
    commands[command](focusedRow());
    event.preventDefault();
  });

  function snooze(
    { item, neighbor }: { item: Notification; neighbor: HTMLElement | null },
    until: string | null,
  ) {
    if (until !== null && !showSnoozed) focusAfterSnooze.current = neighbor;
    inbox.snooze(item, until);
    setSnoozing(null);
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <ListHeader
        title="Inbox"
        note={null}
        controls={
          <>
            <Menu modal={false}>
              <DisplayTrigger />
              <MenuContent align="end">
                <CheckChoice
                  label="Show snoozed"
                  checked={showSnoozed}
                  onChange={setShowSnoozed}
                />
              </MenuContent>
            </Menu>
            <Menu modal={false}>
              <MenuTrigger
                aria-label="Inbox actions"
                title="Inbox actions"
                className={`${buttonStyles("secondary")} w-8 px-0 text-base any-pointer-coarse:size-11`}
              >
                <span aria-hidden>⋯</span>
              </MenuTrigger>
              <MenuContent align="end">
                {actions.map(([command, label, key, shortcuts, enabled]) => (
                  <MenuItem
                    key={command}
                    aria-keyshortcuts={shortcuts}
                    disabled={!enabled}
                    className="data-disabled:text-ink-faint any-pointer-coarse:h-11"
                    onSelect={() => commands[command](null)}
                  >
                    {label}
                    <kbd aria-hidden className="ml-auto text-xs text-ink-muted">
                      {key}
                    </kbd>
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </>
        }
        links={
          inboxTab &&
          inboxTabs.map(({ tab, label, search }) => {
            const unread = unreadCountOf(tab, everyGroup, everyNotice);
            return (
              <Link
                key={tab}
                ref={tab === "other" ? otherTab : undefined}
                to="/inbox"
                search={search}
                activeOptions={{ exact: true }}
                aria-current={tab === inboxTab ? "page" : undefined}
                className={headerLink}
              >
                {label}
                {unread === null ? null : (
                  <span className="tabular-nums">
                    {" "}
                    {unread}
                    <span className="sr-only"> unread</span>
                  </span>
                )}
              </Link>
            );
          })
        }
      />
      <div className="mt-2 grid gap-2 empty:hidden">
        <ErrorAlert error={inbox.error} />
        {notices.isLoadingError && (
          <FormAlert>
            <span className="flex flex-wrap items-center gap-2">
              <span>Project updates could not load.</span>
              <Button
                className="any-pointer-coarse:min-h-11"
                disabled={notices.isFetching}
                onClick={() => void notices.refetch()}
              >
                Try again
              </Button>
            </span>
          </FormAlert>
        )}
      </div>
      {items.length === 0 ? (
        <EmptyState
          title={view.empty}
          action={
            inboxTab === "priority" && unreadInOther !== null ? (
              <div className="basis-full">
                <Link
                  to="/inbox"
                  search={{ tab: "other" }}
                  onClick={() => otherTab.current?.focus()}
                  className="font-medium underline"
                >
                  {unreadInOther} unread in Other
                </Link>
              </div>
            ) : null
          }
        >
          {view.lists}
        </EmptyState>
      ) : (
        <ul {...list} aria-label="Notifications" className={`mt-4 ${rows}`}>
          {items.map((entry) => (
            <InboxRow
              key={entry.task.id}
              entry={entry}
              opened={
                entry.kind === "task"
                  ? { id: entry.item.id, tab, showSnoozed }
                  : undefined
              }
              onOpen={(click) => {
                rememberOpened(entryHrefId(entry), click);
                if (
                  entry.kind === "notice" &&
                  online &&
                  entry.item.readAt === null &&
                  click.button === 0 &&
                  !(
                    click.metaKey ||
                    click.ctrlKey ||
                    click.shiftKey ||
                    click.altKey
                  )
                ) {
                  inbox.markNoticeRead(entry.item.id, true);
                }
              }}
              onCommand={(command) => commands[command](focusedRow())}
            />
          ))}
        </ul>
      )}
      <Dialog
        open={snoozing !== null}
        onOpenChange={(open) => {
          if (!open) setSnoozing(null);
        }}
      >
        {snoozing === null ? null : (
          <SnoozeForm
            item={snoozing.item}
            onChoose={(until) => snooze(snoozing, until)}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              focusAfterLeaving(focusAfterSnooze.current);
            }}
          />
        )}
      </Dialog>
    </div>
  );
}

function InboxRow({
  entry,
  opened,
  onOpen,
  onCommand,
}: {
  entry: InboxEntry;
  opened?: Opened | undefined;
  onOpen: (click: MouseEvent) => void;
  onCommand: (command: InboxCommand) => void;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const chosen = useRef<InboxCommand | null>(null);
  const unread = entry.item.readAt === null;
  const notice = entry.kind === "notice" ? entry.item : null;
  const task = entry.kind === "task" ? entry.item : null;
  const preview = task && unread ? task.mentionPreview : undefined;
  const activity =
    task && preview
      ? { ...task, actor: preview.actor, type: "taskCommentMention" as const }
      : task;
  const holderId = task?.task.holderId ?? null;
  const moved =
    !!task &&
    !unread &&
    task.type === "taskReturnedToYou" &&
    holderId !== confirmedPerson();
  let commentText: ReactNode = task
    ? (preview?.text ?? task.comment?.text ?? task.comment?.excerpt)
    : notice?.update.text || notice?.update.excerpt;
  if (moved)
    commentText = holderId ? <ActorName id={holderId} /> : "Unassigned";
  const title = task ? task.task.title : (notice?.outcome.name ?? "");
  const actions = [
    ["toggleRead", unread ? "Mark as read" : "Mark as unread", "U"],
    ...(task ? ([["snooze", "Snooze…", "H"]] as const) : []),
    ["archive", "Archive", "Backspace"],
  ] as const;
  const linkClass =
    "@container flex min-w-0 flex-1 items-start gap-3 px-3 py-2 text-[13px] outline-offset-[-2px] any-pointer-coarse:min-h-11";
  const body = (
    <>
      <span className="mt-1.5 size-2 shrink-0">
        {unread ? (
          <>
            <span aria-hidden className="block size-2 rounded-full bg-focus" />
            <span className="sr-only">Unread</span>
          </>
        ) : null}
      </span>
      {activity ? (
        <NotificationIcon type={activity.type} />
      ) : (
        <OutcomeIcon className="mt-0.5 text-ink-muted" />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 md:grid md:grid-cols-[minmax(0,1fr)_auto] md:items-baseline md:gap-x-3">
        <bdi className={`min-w-0 truncate ${unread ? "font-medium" : ""}`}>
          {title}
        </bdi>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-ink-muted [overflow-wrap:anywhere] md:col-span-2 md:row-start-2">
          <span>
            {activity
              ? inboxSentence(activity)
              : notice
                ? noticeSentence(notice)
                : ""}
          </span>
          {task &&
          unread &&
          !preview &&
          task.unreadMention &&
          task.category !== "mentions" ? (
            <span className="font-medium text-ink">Mentioned you</span>
          ) : null}
          {commentText ? (
            <span
              dir="auto"
              className="min-w-0 grow basis-32 max-md:basis-full max-md:line-clamp-2 md:truncate"
            >
              {moved && holderId && "Now with "}
              {commentText}
            </span>
          ) : null}
          {task?.snoozedUntilAt ? (
            <span className="text-xs">
              Snoozed until <When at={task.snoozedUntilAt} />
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-baseline gap-3 @max-[17rem]:flex-wrap md:col-start-2 md:row-start-1">
          {task ? (
            <>
              <span className="font-mono text-xs text-ink-muted">
                {task.task.identifier}
              </span>
              {task.waitingForYou && (
                <span
                  role="img"
                  aria-label="Waiting for you"
                  title="Waiting for you"
                >
                  <WaitingIcon />
                </span>
              )}
            </>
          ) : notice ? (
            <span className="text-xs text-ink-muted">
              {healthLabels[notice.update.health]}
            </span>
          ) : null}
          <ShortWhen at={entry.item.createdAt} />
        </span>
      </span>
    </>
  );
  return (
    <li
      className="group flex border-line border-b last:border-b-0 hover:bg-hover has-focus-visible:bg-hover"
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      {task ? (
        <Link
          ref={link}
          to="/tasks/$identifier"
          params={{ identifier: task.task.identifier }}
          hash={taskHref(task).hash}
          state={({ __TSR_key: from }) => ({
            ...(opened && { opened: { ...opened, from } }),
          })}
          data-row
          onClick={onOpen}
          className={linkClass}
        >
          {body}
        </Link>
      ) : notice ? (
        <Link
          ref={link}
          to="/project/$id"
          params={{ id: notice.outcome.id }}
          hash={noticeHash(notice)}
          data-row
          onClick={onOpen}
          className={linkClass}
        >
          {body}
        </Link>
      ) : null}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuTrigger
          aria-label={`Actions for ${title}`}
          className="grid w-8 shrink-0 place-items-center text-base text-ink-muted opacity-0 outline-offset-[-2px] hover:text-ink group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 any-pointer-coarse:min-h-11 any-pointer-coarse:w-11 any-pointer-coarse:opacity-100"
        >
          <span aria-hidden>⋯</span>
        </MenuTrigger>
        <MenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            const moved = event.defaultPrevented && document.activeElement;
            event.preventDefault();
            if (chosen.current || !moved) link.current?.focus();
            if (chosen.current !== null) onCommand(chosen.current);
            chosen.current = null;
            if (moved) (moved as HTMLElement).focus();
          }}
        >
          {actions.map(([command, label, key]) => (
            <MenuItem
              key={command}
              className="any-pointer-coarse:h-11"
              onSelect={() => {
                chosen.current = command;
              }}
            >
              {label}
              <kbd aria-hidden className="ml-auto text-xs text-ink-muted">
                {key}
              </kbd>
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </li>
  );
}

function SnoozeForm({
  item,
  onChoose,
  onCloseAutoFocus,
}: {
  item: Notification;
  onChoose: (until: string | null) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [now, setNow] = useState(() => new Date());
  const [error, setError] = useState<string | undefined>();
  const min = localDateTimeInput(
    new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 60_000),
  );
  function chooseAt(until: Date) {
    if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
      setNow(new Date());
      setError("Choose a future date and time.");
      return;
    }
    setError(undefined);
    onChoose(until.toISOString());
  }
  return (
    <DialogContent title="Snooze until" onCloseAutoFocus={onCloseAutoFocus}>
      <div className="grid grid-cols-2 gap-2 sm:grid-flow-col sm:auto-cols-fr">
        {snoozeChoices(now).map((choice) => (
          <Button
            key={choice.label}
            className="h-auto min-h-9 flex-col gap-0 py-1.5 any-pointer-coarse:min-h-11"
            onClick={() => chooseAt(choice.until)}
          >
            <span>{choice.label}</span>
            <time
              dateTime={choice.until.toISOString()}
              className="text-xs font-normal text-ink-muted"
            >
              {snoozeChoiceTime(choice.until, now)}
            </time>
          </Button>
        ))}
      </div>
      <form
        className="grid grid-cols-[1fr_auto] items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const until = textOf(new FormData(event.currentTarget), "until");
          chooseAt(new Date(until));
        }}
      >
        <TextField
          label="Date and time"
          name="until"
          type="datetime-local"
          min={min}
          error={error}
          onChange={() => setError(undefined)}
          required
        />
        <Button
          type="submit"
          variant="primary"
          className="h-9 any-pointer-coarse:h-11"
        >
          Snooze
        </Button>
      </form>
      {item.snoozedUntilAt === null ? null : (
        <Button
          variant="ghost"
          className="any-pointer-coarse:h-11"
          onClick={() => onChoose(null)}
        >
          Unsnooze
        </Button>
      )}
    </DialogContent>
  );
}

export type CommandNotice = string | { step: Undo; error?: string };

let told = false;
const noteInput = ({ type }: Event) => {
  told = type === "keydown" || type === "drop";
};
for (const type of ["keydown", "drop", "pointerdown", "touchmove", "wheel"])
  globalThis.addEventListener?.(type, noteInput, {
    capture: true,
    passive: true,
  });

export function useInboxUndo(
  message: CommandNotice | null,
  setMessage: Dispatch<SetStateAction<CommandNotice | null>>,
) {
  const shown = typeof message === "string" ? null : message;
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const [restored, setRestored] = useState<Restore | null>(null);
  const steps = useRef<Undo[]>([]).current;
  const online = useOnline();
  const queryClient = useQueryClient();
  const undoing = useMutation({
    scope: inboxScope,
    onMutate: () => ({
      session: currentSession(),
      active: document.activeElement,
      entry: history.state?.__TSR_key,
      focusStayed: watchFocus(),
    }),
    mutationFn: async (step: Undo) => {
      if (step.waiting !== "refused") await step.request();
    },
    onSettled: (_, error, step, start) => {
      void refreshInbox(queryClient);
      if (step.waiting === "refused" || (step.scope && !steps.includes(step)))
        return;
      if (error) step.sent = false;
      if (start?.session !== currentSession()) return;
      if (error) return setMessage({ step, error: problemMessage(error) });
      const next = step.problem ? { step, error: step.problem } : null;
      setMessage((value) =>
        next || (typeof value === "object" && value?.step === step)
          ? next
          : value,
      );
      if (step.task === undefined || !start.focusStayed()) return;
      const active = document.activeElement ?? document.body;
      if (
        location.pathname !== "/inbox" &&
        active.matches("body, [role=status] *")
      ) {
        focusPageHeading();
        start.active = document.activeElement;
        start.focusStayed = watchFocus();
      }
      setRestored({
        identifier: step.task.identifier,
        ready: () =>
          start.session === currentSession() &&
          start.entry === history.state?.__TSR_key &&
          start.focusStayed() &&
          [
            start.active,
            start.active?.isConnected ? null : document.body,
          ].includes(document.activeElement),
        hasFocus: () =>
          start.active?.matches("a[data-row]") === true &&
          start.active.getAttribute("href") ===
            document.activeElement?.getAttribute("href"),
        clear: () => setRestored(null),
      });
    },
  });
  useEffect(
    () =>
      onSessionChange(() => {
        steps.length = 0;
        setMessage(null);
      }),
    [setMessage, steps],
  );
  useEffect(() => {
    if (online)
      setMessage((shown) =>
        typeof shown === "object" && shown?.error === offlineMessage
          ? { step: shown.step }
          : shown,
      );
  }, [online, setMessage]);
  function takeBack(step: Undo) {
    if (step.sent || (step.onlineOnly && !online)) return;
    step.sent = true;
    undoing.mutate(step);
  }
  useKeyDown((event) => {
    if (event.defaultPrevented) return;
    const undoKey =
      event.key.toLowerCase() === "z" &&
      event.metaKey !== event.ctrlKey &&
      !event.shiftKey &&
      !(event.altKey || event.repeat || insideKeyOwner(event.target));
    if (!undoKey) return;
    const step =
      shown?.error && !shown.step.sent
        ? shown.step
        : steps.findLast(
            (step) =>
              !step.sent &&
              step.waiting !== "refused" &&
              (step.paths.includes(location.pathname) ||
                step === shown?.step ||
                step.waiting === "pending"),
          );
    if (!step) return;
    takeBack(step);
    event.preventDefault();
  });
  const visible =
    typeof message === "object" &&
    message !== null &&
    !message.error &&
    !isLatestUndo(steps, message.step)
      ? null
      : message;
  return {
    takeBack,
    online,
    visible,
    context: {
      steps,
      restored,
      start: (step: Undo) => {
        step.waiting = "pending";
        step.replaces = true;
        steps.push(step);
        refresh();
      },
      show: (step: Undo, changed = true) => {
        if (changed && !step.sent && steps.includes(step)) {
          setMessage((value) => {
            const old = typeof value === "object" ? value?.step : undefined;
            if (old && steps.indexOf(old) > steps.indexOf(step)) return value;
            return { step };
          });
        }
        refresh();
      },
      forgetArchive: (id: TaskId) => {
        for (const step of steps)
          if (step.archivedTask === id) step.waiting = "refused";
        setMessage((value) =>
          typeof value === "object" && value?.step.archivedTask === id
            ? null
            : value,
        );
      },
      forgetScope: (scope: string) => {
        for (let index = steps.length - 1; index >= 0; index--)
          if (steps[index]?.scope === scope) steps.splice(index, 1);
        setMessage((value) =>
          typeof value === "object" && value?.step.scope === scope
            ? null
            : value,
        );
      },
      record: async (
        change: UndoChange,
        sent: Promise<Written[]>,
        asked = 1,
        scope?: string,
        statusName?: string,
      ) => {
        const step = undoOf(queryClient, change, sent, asked);
        const modal =
          typeof change === "object" &&
          ("dueOn" in change ||
            "delegateId" in change ||
            "duplicateOf" in change ||
            "related" in change ||
            "removeRelated" in change);
        const show = asked > 1 || told || typeof change === "string" || modal;
        if (!step) return;
        if (scope) step.scope = scope;
        steps.push(step);
        await step.settled;
        if (
          !(show || statusName) ||
          step.waiting ||
          step.sent ||
          !steps.includes(step)
        )
          return;
        if (statusName)
          step.done = `${step.task.identifier} moved to ${statusName}.`;
        setMessage((value) => {
          const old = typeof value === "object" ? value?.step : undefined;
          if (old && steps.indexOf(old) > steps.indexOf(step)) return value;
          old?.paths.push(location.pathname);
          return { step };
        });
      },
    },
  };
}

export function useOpenedNotification(
  taskId: TaskId,
  identifier: string,
  narrow = false,
) {
  const { opened, __TSR_key: entry } = useLocation().state;
  const { id, tab = "priority", showSnoozed } = opened ?? {};
  const { data = [] } = useQuery({ ...inboxQuery, enabled: !!opened });
  const item = id ? data.find(({ task }) => task.id === taskId) : undefined;
  const visible = data.filter(
    (each) =>
      (each.inboxTab ?? tab) === tab &&
      (showSnoozed || each.snoozedUntilAt === null),
  );
  const index = item ? visible.indexOf(item) : -1;
  const neighbors = index < 0 ? [] : [visible[index - 1], visible[index + 1]];
  const from = useRef<HTMLElement | null>(null);
  const navigate = useNavigate();
  const router = useRouter();
  const [snoozing, setSnoozing] = useState(false);
  const session = currentSession();
  const here = () =>
    history.state?.__TSR_key === entry && session === currentSession();
  const go = async (next?: Notification, focusStayed = watchFocus()) => {
    if (next && opened?.from)
      saveRow(opened.from, next.task.identifier, visible.indexOf(next));
    const inboxHref = tab === "other" ? "/inbox?tab=other" : "/inbox";
    const destination = next && taskHref(next);
    await navigate({
      href: destination?.href ?? inboxHref,
      state: next ? { opened: { ...opened, id: next.id, tab } } : {},
      replace: true,
    });
    if (
      !destination?.hash &&
      (focusStayed() || document.activeElement === document.body)
    )
      focusPageHeading();
  };
  const inbox = useInboxChanges(({ done }, focusStayed) => {
    if (!id || !here() || done.startsWith("Unsnoozed ")) return;
    return go(neighbors[1], focusStayed);
  });
  const held = useRef(false);
  const wasSaving = useRef(false);
  useEffect(() => {
    const lost = snoozing || held.current || wasSaving.current;
    wasSaving.current = inbox.pending;
    if (item || inbox.pending || !lost) return;
    held.current = false;
    setSnoozing(false);
    from.current = null;
    if (document.activeElement !== document.body) return;
    const { scrollX, scrollY } = window;
    focusPageHeading();
    window.scrollTo(scrollX, scrollY);
  });
  useKeyDown((event) => {
    const command =
      here() && singleKeyShortcutsOn() && inboxCommandOf(event, true);
    if (!item || !id || inbox.pending || getSelection()?.isCollapsed === false)
      return;
    if (command === "next" || command === "previous") {
      const next = neighbors[command === "previous" ? 0 : 1];
      if (next) void go(next);
    } else if (command === "snooze" || command === "archive") {
      from.current = document.activeElement as HTMLElement;
      if (command === "snooze") setSnoozing(true);
      else inbox.archive({ ...item, id });
    } else return;
    event.preventDefault();
  });
  const shortcuts = singleKeyShortcutsOn();
  const backLink = (
    <Link
      to="/inbox"
      search={tab === "other" ? { tab: "other" } : {}}
      aria-label="Back to Inbox"
      className={buttonStyles("ghost")}
      onClick={(event) => {
        if (
          opened?.from &&
          router.history.canGoBack() &&
          event.button === 0 &&
          !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        ) {
          event.preventDefault();
          router.history.back();
        }
      }}
    >
      <span aria-hidden>‹</span> Inbox
    </Link>
  );
  const pager = ["K", "J"].map((key, index) => (
    <Button
      key={key}
      title={index === 0 ? "Previous notification" : "Next notification"}
      aria-keyshortcuts={shortcuts ? key : undefined}
      aria-disabled={!neighbors[index]}
      tabIndex={neighbors[index] ? undefined : -1}
      className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
      onClick={() => {
        const next = neighbors[index];
        if (next) void go(next);
      }}
    >
      <Chevron className={index === 0 ? "rotate-90" : "-rotate-90"} />
    </Button>
  ));
  const actions = item && id && (
    <>
      <fieldset
        ref={(buttons) => () => {
          held.current = !!buttons?.contains(document.activeElement);
        }}
        aria-label={narrow ? "Inbox navigation" : "Notification actions"}
        className={`flex gap-1 any-pointer-coarse:[&_a]:h-11 any-pointer-coarse:[&_button]:h-11 ${narrow ? "items-center any-pointer-coarse:[&_button]:min-w-11" : "flex-wrap"}`}
        disabled={inbox.pending}
      >
        {backLink}
        <Button
          title={
            shortcuts ? "Archive notification (Backspace or Delete)" : undefined
          }
          aria-label={narrow ? "Archive notification" : undefined}
          aria-keyshortcuts={shortcuts ? "Backspace Delete" : undefined}
          className={narrow ? "w-8 px-0" : undefined}
          onClick={() => inbox.archive({ ...item, id })}
        >
          {narrow ? (
            <svg
              aria-hidden
              viewBox="0 0 16 16"
              className="size-4 shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M2 2.5h12v3H2zM3 5.5v8h10v-8M6.5 8.5h3" />
            </svg>
          ) : (
            "Archive notification"
          )}
        </Button>
        <Button
          title={shortcuts ? "Snooze notification (H)" : undefined}
          aria-label={narrow ? "Snooze…" : undefined}
          aria-keyshortcuts={shortcuts ? "H" : undefined}
          className={narrow ? "w-8 px-0" : undefined}
          onClick={(event) => {
            from.current = event.currentTarget;
            setSnoozing(true);
          }}
        >
          {narrow ? <DueIcon due="soon" /> : "Snooze…"}
        </Button>
        {narrow ? (
          <span className="ml-auto flex items-center gap-1">{pager}</span>
        ) : (
          pager
        )}
      </fieldset>
      {!narrow && <ErrorAlert error={inbox.error} />}
      <Dialog open={snoozing} onOpenChange={setSnoozing}>
        <SnoozeForm
          item={item}
          onChoose={(until) => {
            setSnoozing(false);
            inbox.snooze({ ...item, id }, until);
          }}
          onCloseAutoFocus={() => from.current?.focus({ preventScroll: true })}
        />
      </Dialog>
    </>
  );
  const onGiveBack = () => {
    if (id && session === currentSession())
      inbox.archive({ id, task: { identifier } }, true);
  };
  const bar = narrow && (actions || inbox.error) && (
    <>
      {actions}
      <ErrorAlert error={inbox.error} />
    </>
  );
  return { actions: narrow ? null : actions, bar, onGiveBack };
}
