import {
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  type InboxTab,
  type Notification,
  type NotificationId,
  type NotificationsUpTo,
  readAllNotificationsRoute,
  type UpdateNotification,
  updateNotificationRoute,
} from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type MouseEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { api, inboxQuery } from "../api.ts";
import { textOf } from "../forms.ts";
import {
  everyItemHasATab,
  firstWakeAt,
  type InboxCommand,
  inboxCommandOf,
  inboxSentence,
  newestShownId,
  snoozeChoices,
  unreadCountOf,
} from "../inbox.ts";
import { focusPageHeading } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { CheckChoice, DisplayTrigger } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { NotificationIcon } from "../ui/icons.tsx";
import { Menu, MenuContent } from "../ui/menu.tsx";
import { rows } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useReturnFocus } from "../ui/use-return-focus.ts";
import { useRowNavigation } from "../ui/use-row-navigation.ts";
import { When } from "../ui/when.tsx";

function useInboxChanges() {
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (send: () => Promise<unknown>) => send(),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["notifications"] }),
    scope: { id: "notifications" },
  });
  return {
    error: change.error,
    update: (id: NotificationId, body: UpdateNotification) => {
      if (body.read !== undefined) {
        const readAt = body.read ? new Date().toISOString() : null;
        queryClient.setQueryData(inboxQuery.queryKey, (items) =>
          items?.map((item) => (item.id === id ? { ...item, readAt } : item)),
        );
      }
      change.mutate(() =>
        api.request(updateNotificationRoute, { params: { id }, body }),
      );
    },
    archive: (id: NotificationId) =>
      change.mutate(() =>
        api.request(archiveNotificationRoute, { params: { id } }),
      ),
    readAll: (body: NotificationsUpTo) =>
      change.mutate(() => api.request(readAllNotificationsRoute, { body })),
    archiveRead: (body: NotificationsUpTo) =>
      change.mutate(() => api.request(archiveReadNotificationsRoute, { body })),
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

type Focused = {
  item: Notification;
  row: HTMLElement;
  neighbor: HTMLElement | null;
};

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

export function InboxScreen({ tab }: { tab: InboxTab }) {
  const [showSnoozed, setShowSnoozed] = useState(false);
  const { data: everyGroup } = useSuspenseQuery(inboxQuery);
  const inboxTab = everyItemHasATab(everyGroup) ? tab : undefined;
  const items = everyGroup.filter(
    (item) =>
      (showSnoozed || item.snoozedUntilAt === null) &&
      (inboxTab === undefined || item.inboxTab === inboxTab),
  );
  const unreadInOther = unreadCountOf("other", everyGroup);
  const otherTab = useRef<HTMLAnchorElement>(null);
  const view = inboxTabs.find((each) => each.tab === inboxTab) ?? wholeInbox;
  const listRef = useRowNavigation<HTMLUListElement>();
  const rememberOpened = useReturnFocus(listRef);
  const inbox = useInboxChanges();
  useReloadWhenASnoozeEnds(firstWakeAt(everyGroup));
  const [snoozing, setSnoozing] = useState<Focused | null>(null);
  const focusAfterSnooze = useRef<HTMLElement | null>(null);

  function focusedRow(): Focused | null {
    const shown = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [],
    );
    const active = document.activeElement;
    const index = active instanceof HTMLElement ? shown.indexOf(active) : -1;
    const item = items[index];
    const row = shown[index];
    if (item === undefined || row === undefined) return null;
    return {
      item,
      row,
      neighbor: shown[index + 1] ?? shown[index - 1] ?? null,
    };
  }

  function upToNewestShown(act: (body: NotificationsUpTo) => void) {
    const upToId = newestShownId(items);
    if (upToId !== null) act({ upToId, inboxTab });
  }

  const commands: Record<InboxCommand, (focused: Focused | null) => void> = {
    toggleRead: (focused) => {
      if (focused === null) return;
      inbox.update(focused.item.id, { read: focused.item.readAt === null });
    },
    readAll: () => upToNewestShown(inbox.readAll),
    snooze: (focused) => {
      if (focused === null) return;
      focusAfterSnooze.current = focused.row;
      setSnoozing(focused);
    },
    archive: (focused) => {
      if (focused === null) return;
      focusAfterLeaving(focused.neighbor);
      inbox.archive(focused.item.id);
    },
    archiveRead: () => upToNewestShown(inbox.archiveRead),
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const command = inboxCommandOf(event);
    if (command === null) return;
    event.preventDefault();
    commands[command](focusedRow());
  });
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  function snooze({ item, neighbor }: Focused, until: string | null) {
    if (until !== null && !showSnoozed) focusAfterSnooze.current = neighbor;
    inbox.update(item.id, { snoozedUntilAt: until });
    setSnoozing(null);
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <ListHeader
        title="Inbox"
        note={null}
        controls={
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
        }
        links={
          inboxTab &&
          inboxTabs.map(({ tab, label, search }) => {
            const unread = unreadCountOf(tab, everyGroup);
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
      <div className="mt-2 empty:hidden">
        <ErrorAlert error={inbox.error} />
      </div>
      {items.length === 0 ? (
        <EmptyState
          title={view.empty}
          action={
            inboxTab === "priority" && unreadInOther !== null ? (
              <Link
                to="/inbox"
                search={{ tab: "other" }}
                onClick={() => otherTab.current?.focus()}
                className="font-medium underline"
              >
                {unreadInOther} unread in Other
              </Link>
            ) : null
          }
        >
          {view.lists}
        </EmptyState>
      ) : (
        <ul ref={listRef} aria-label="Notifications" className={`mt-4 ${rows}`}>
          {items.map((item) => (
            <InboxRow
              key={item.task.id}
              item={item}
              onOpen={(click) => {
                rememberOpened(item.task.identifier, click);
                if (item.readAt === null) inbox.update(item.id, { read: true });
              }}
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
  item,
  onOpen,
}: {
  item: Notification;
  onOpen: (click: MouseEvent) => void;
}) {
  const unread = item.readAt === null;
  const commentText = item.comment?.text ?? item.comment?.excerpt;
  return (
    <li className="border-line border-b last:border-b-0">
      <Link
        to="/tasks/$identifier"
        params={{ identifier: item.task.identifier }}
        data-row
        onClick={onOpen}
        className="flex items-start gap-3 px-3 py-2 text-[13px] outline-offset-[-2px] hover:bg-hover focus-visible:bg-hover"
      >
        <span className="mt-1.5 size-2 shrink-0">
          {unread ? (
            <>
              <span
                aria-hidden
                className="block size-2 rounded-full bg-focus"
              />
              <span className="sr-only">Unread</span>
            </>
          ) : null}
        </span>
        <NotificationIcon type={item.type} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 md:grid md:grid-cols-[minmax(0,1fr)_auto] md:items-baseline md:gap-x-3">
          <span className={`min-w-0 truncate ${unread ? "font-medium" : ""}`}>
            {item.task.title}
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-ink-muted [overflow-wrap:anywhere] md:col-span-2 md:row-start-2">
            <span>{inboxSentence(item)}</span>
            {commentText ? (
              <span className="min-w-0 grow basis-32 truncate">
                {commentText}
              </span>
            ) : null}
            {item.snoozedUntilAt === null ? null : (
              <span className="text-xs">
                Snoozed until <When at={item.snoozedUntilAt} />
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-baseline gap-3 md:col-start-2 md:row-start-1">
            <span className="font-mono text-xs text-ink-muted">
              {item.task.identifier}
            </span>
            <When at={item.createdAt} />
          </span>
        </span>
      </Link>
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
  const [now] = useState(() => new Date());
  return (
    <DialogContent title="Snooze until" onCloseAutoFocus={onCloseAutoFocus}>
      <div className="grid grid-cols-3 gap-2">
        {snoozeChoices(now).map((choice) => (
          <Button
            key={choice.label}
            onClick={() => onChoose(choice.until.toISOString())}
          >
            {choice.label}
          </Button>
        ))}
      </div>
      <form
        className="grid grid-cols-[1fr_auto] items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const until = textOf(new FormData(event.currentTarget), "until");
          onChoose(new Date(until).toISOString());
        }}
      >
        <TextField
          label="Date and time"
          name="until"
          type="datetime-local"
          required
        />
        <Button type="submit" variant="primary" className="h-9">
          Snooze
        </Button>
      </form>
      {item.snoozedUntilAt === null ? null : (
        <Button variant="ghost" onClick={() => onChoose(null)}>
          Unsnooze
        </Button>
      )}
    </DialogContent>
  );
}
