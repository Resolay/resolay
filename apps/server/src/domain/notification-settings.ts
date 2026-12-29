import {
  NotificationCategory,
  NotificationChannel,
  type NotificationChannelPreferences,
  type NotificationSettings,
  type NotificationType,
  notificationCategoryOf,
  type OutcomeNoticeKind,
  outcomeNoticeCategory,
  type UpdateNotificationSettings,
} from "@resolay/schema";

const everyChannelOn = (): NotificationChannelPreferences => ({
  desktop: true,
  mobile: true,
  email: true,
});

export const defaultNotificationSettings: NotificationSettings = {
  notificationCategoryPreferences: {
    assignments: everyChannelOn(),
    mentions: everyChannelOn(),
    commentsAndReplies: everyChannelOn(),
    statusChanges: everyChannelOn(),
    pullRequests: everyChannelOn(),
  },
  notificationChannelPreferences: everyChannelOn(),
};

function mergedChannels(
  stored: NotificationChannelPreferences,
  change:
    | { [Channel in NotificationChannel]?: boolean | undefined }
    | undefined,
): NotificationChannelPreferences {
  return {
    desktop: change?.desktop ?? stored.desktop,
    mobile: change?.mobile ?? stored.mobile,
    email: change?.email ?? stored.email,
  };
}

export function mergedSettings(
  stored: NotificationSettings,
  change: UpdateNotificationSettings,
): NotificationSettings {
  const categories = change.notificationCategoryPreferences ?? {};
  return {
    notificationCategoryPreferences: Object.fromEntries(
      NotificationCategory.options.map((category) => [
        category,
        mergedChannels(
          stored.notificationCategoryPreferences[category],
          categories[category],
        ),
      ]),
    ) as NotificationSettings["notificationCategoryPreferences"],
    notificationChannelPreferences: mergedChannels(
      stored.notificationChannelPreferences,
      change.notificationChannelPreferences,
    ),
  };
}

function categoriesWithEmailOn(
  settings: NotificationSettings,
): NotificationCategory[] {
  return NotificationCategory.options.filter(
    (category) =>
      settings.notificationChannelPreferences.email &&
      settings.notificationCategoryPreferences[category].email,
  );
}

export function asksForEmail(change: UpdateNotificationSettings): boolean {
  return (
    change.notificationChannelPreferences?.email === true ||
    Object.values(change.notificationCategoryPreferences ?? {}).some(
      (category) => category?.email === true,
    )
  );
}

export function categoriesGainingEmail(
  before: NotificationSettings,
  after: NotificationSettings,
): NotificationCategory[] {
  const switchTurnedOn =
    !before.notificationChannelPreferences.email &&
    after.notificationChannelPreferences.email;
  if (switchTurnedOn) return [...NotificationCategory.options];
  const emailedBefore = new Set(categoriesWithEmailOn(before));
  return categoriesWithEmailOn(after).filter(
    (category) => !emailedBefore.has(category),
  );
}

export type ChannelSupport = { emailConfigured: boolean };

export function effectiveSettings(
  stored: NotificationSettings,
  { emailConfigured }: ChannelSupport,
): NotificationSettings {
  if (emailConfigured) return stored;
  const emailOff = (preferences: NotificationChannelPreferences) => ({
    ...preferences,
    email: false,
  });
  return {
    notificationCategoryPreferences: Object.fromEntries(
      NotificationCategory.options.map((category) => [
        category,
        emailOff(stored.notificationCategoryPreferences[category]),
      ]),
    ) as NotificationSettings["notificationCategoryPreferences"],
    notificationChannelPreferences: emailOff(
      stored.notificationChannelPreferences,
    ),
  };
}

export function deliveryChannels(
  stored: NotificationSettings,
  type: NotificationType | OutcomeNoticeKind,
  support: ChannelSupport,
): NotificationChannel[] {
  const settings = effectiveSettings(stored, support);
  const category =
    settings.notificationCategoryPreferences[
      outcomeNoticeCategory[type as OutcomeNoticeKind] ??
        notificationCategoryOf[type as NotificationType]
    ];
  return NotificationChannel.options.filter(
    (channel) =>
      settings.notificationChannelPreferences[channel] && category[channel],
  );
}
