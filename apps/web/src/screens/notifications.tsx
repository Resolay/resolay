import {
  createMyChatIntegrationRoute,
  deletePushSubscriptionRoute,
  type NotificationCategory,
  type NotificationChannel,
  type PushSubscription,
  testPushSubscriptionsRoute,
  type UpdateNotificationSettings,
  updateNotificationSettingsRoute,
} from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  api,
  instanceQuery,
  myChatIntegrationsQuery,
  notificationSettingsQuery,
  pushSubscriptionsQuery,
} from "../api.ts";
import {
  iosOutsideTheApp,
  pushManagerOn,
  turnOnPush,
  unsubscribeThisBrowser,
} from "../browser-push.ts";
import { type DevicePush, devicePushOf } from "../push.ts";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { When } from "../ui/when.tsx";
import { ChatChannels } from "./chat-channels.tsx";

export function NotificationsScreen() {
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Notifications</h1>
      </header>
      <ChannelPreferences />
      <PushNotifications />
      <ChatChannels
        description="Resolay posts to each channel when someone else makes you the holder of a task."
        query={myChatIntegrationsQuery}
        create={(channel, form) =>
          api.request(createMyChatIntegrationRoute, {
            body: { ...channel, mentions: form.get("mentions") === "on" },
          })
        }
        createField={
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" name="mentions" defaultChecked />
            Also post comments that mention me
          </label>
        }
      />
    </div>
  );
}

const channels: { key: NotificationChannel; label: string }[] = [
  { key: "desktop", label: "Desktop" },
  { key: "mobile", label: "Mobile" },
  { key: "email", label: "Email" },
];

const categories: { key: NotificationCategory; label: string }[] = [
  { key: "assignments", label: "Assignments" },
  { key: "mentions", label: "Mentions" },
  { key: "commentsAndReplies", label: "Comments and replies" },
  { key: "statusChanges", label: "Status changes" },
];

function ChannelPreferences() {
  const queryClient = useQueryClient();
  const { data: settings } = useSuspenseQuery(notificationSettingsQuery);
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const shown = instance.emailConfigured
    ? channels
    : channels.filter((channel) => channel.key !== "email");
  const save = useMutation({
    mutationFn: (body: UpdateNotificationSettings) =>
      api.request(updateNotificationSettingsRoute, { body }),
    onSuccess: (saved) =>
      queryClient.setQueryData(notificationSettingsQuery.queryKey, saved),
    scope: { id: "notification-settings" },
  });
  const channelOn = settings.notificationChannelPreferences;
  return (
    <Section
      title={
        instance.emailConfigured
          ? "Desktop, mobile, and email"
          : "Desktop and mobile"
      }
    >
      <p className="-mt-2 text-[13px] text-ink-muted">
        Your Inbox always gets every notification.
      </p>
      <table className="w-full overflow-hidden rounded-lg border border-line bg-surface text-[13px]">
        <thead>
          <tr className="border-line border-b">
            <th scope="col" className="px-3 py-2 text-left">
              <span className="sr-only">Category</span>
            </th>
            {shown.map((channel) => (
              <th key={channel.key} scope="col" className="w-32 px-3 py-2">
                <button
                  type="button"
                  role="switch"
                  aria-checked={channelOn[channel.key]}
                  disabled={save.isPending}
                  onClick={() =>
                    save.mutate({
                      notificationChannelPreferences: {
                        [channel.key]: !channelOn[channel.key],
                      },
                    })
                  }
                  className="inline-flex items-center gap-2 rounded-md px-1 font-medium"
                >
                  {channel.label}
                  <span
                    aria-hidden
                    className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${channelOn[channel.key] ? "bg-focus" : "bg-line"}`}
                  >
                    <span
                      className={`size-3 rounded-full bg-surface shadow-sm transition-transform ${channelOn[channel.key] ? "translate-x-3" : ""}`}
                    />
                  </span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {categories.map((category) => (
            <tr
              key={category.key}
              className="border-line border-b last:border-b-0"
            >
              <th scope="row" className="px-3 py-2.5 text-left font-normal">
                {category.label}
              </th>
              {shown.map((channel) => (
                <td key={channel.key} className="px-3 py-2.5 text-center">
                  <input
                    className="size-6"
                    type="checkbox"
                    aria-label={`${category.label} on ${channel.label}`}
                    checked={
                      settings.notificationCategoryPreferences[category.key][
                        channel.key
                      ]
                    }
                    disabled={save.isPending || !channelOn[channel.key]}
                    onChange={(event) =>
                      save.mutate({
                        notificationCategoryPreferences: {
                          [category.key]: {
                            [channel.key]: event.currentTarget.checked,
                          },
                        },
                      })
                    }
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ErrorAlert error={save.error} />
    </Section>
  );
}

const devicePushLines: Record<DevicePush, string> = {
  unavailable: "Push notifications are not available.",
  "add-to-home-screen": "Add Resolay to your Home Screen to get notifications.",
  blocked: "Notifications are blocked in this browser's settings.",
  off: "Push notifications are off for this device.",
  on: "Push notifications are on for this device.",
};

function PushNotifications() {
  const queryClient = useQueryClient();
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const { data: subscriptions } = useSuspenseQuery(pushSubscriptionsQuery);
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: pushSubscriptionsQuery.queryKey,
    });
  const turnOn = useMutation({
    mutationFn: (permission: Promise<NotificationPermission>) =>
      turnOnPush(queryClient, permission),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: async ({ id, current }: PushSubscription) => {
      await api.request(deletePushSubscriptionRoute, { params: { id } });
      if (current) await unsubscribeThisBrowser();
    },
    onSettled: refresh,
  });
  const test = useMutation({
    mutationFn: () => api.request(testPushSubscriptionsRoute),
  });
  const shown = devicePushOf({
    pushOn: instance.vapidPublicKey !== null,
    iosOutsideTheApp: iosOutsideTheApp(),
    pushManager: pushManagerOn,
    permission: pushManagerOn ? Notification.permission : "default",
    registered: subscriptions.some(({ current }) => current),
  });
  return (
    <Section title="Push notifications">
      <p className="-mt-2 text-[13px] text-ink-muted">
        {devicePushLines[shown]}
      </p>
      {shown === "unavailable" ? null : (
        <>
          {shown === "off" ? (
            <div>
              <Button
                variant="primary"
                disabled={turnOn.isPending}
                onClick={() => turnOn.mutate(Notification.requestPermission())}
              >
                Turn on push notifications
              </Button>
            </div>
          ) : null}
          <ErrorAlert error={turnOn.error} />
          {subscriptions.length === 0 ? (
            <p className="text-[13px] text-ink-muted">No devices.</p>
          ) : (
            <ul aria-label="Devices" className={rows}>
              {subscriptions.map((subscription) => {
                const channel = channels.find(
                  ({ key }) => key === subscription.channel,
                )?.label;
                return (
                  <li key={subscription.id} className={row}>
                    <span className="font-medium">{channel}</span>
                    <span className="flex-1 truncate text-ink-muted">
                      {subscription.endpointHint}
                    </span>
                    {subscription.current ? (
                      <span className="text-xs text-ink-muted">
                        This device
                      </span>
                    ) : null}
                    <When at={subscription.createdAt} />
                    <Button
                      variant="ghost"
                      aria-label={
                        subscription.current
                          ? "Remove this device"
                          : `Remove ${channel} device ${subscription.endpointHint}`
                      }
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(subscription)}
                    >
                      Remove
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          <ErrorAlert error={remove.error} />
          {subscriptions.length === 0 ? null : (
            <div className="flex items-center gap-3">
              <Button disabled={test.isPending} onClick={() => test.mutate()}>
                Send a test push
              </Button>
              {test.isSuccess ? (
                <p role="status" className="text-xs text-ink-muted">
                  Test push queued.
                </p>
              ) : null}
            </div>
          )}
          <ErrorAlert error={test.error} />
        </>
      )}
    </Section>
  );
}
