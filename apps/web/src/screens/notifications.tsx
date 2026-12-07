import {
  createMyChatIntegrationRoute,
  type NotificationCategory,
  type NotificationChannel,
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
} from "../api.ts";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { Section } from "../ui/section.tsx";
import { ChatChannels } from "./chat-channels.tsx";

export function NotificationsScreen() {
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Notifications</h1>
      </header>
      <ChannelPreferences />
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
