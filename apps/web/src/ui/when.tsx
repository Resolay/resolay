import { useSyncExternalStore } from "react";
import { shortTime } from "../activity.ts";
import { calendarDay } from "../due.ts";

const timeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function shownTime(at: string): string {
  return timeFormat.format(new Date(at));
}

export function When({
  at,
  className = "text-ink-muted",
}: {
  at: string;
  className?: string;
}) {
  return (
    <time dateTime={at} className={`text-xs ${className}`}>
      {shownTime(at)}
    </time>
  );
}

const renewals = new Set<() => void>();
setInterval(() => renewals.forEach((renew) => void renew()), 10_000);

export function everyTenSeconds(renew: () => void) {
  renewals.add(renew);
  return () => void renewals.delete(renew);
}

export const useToday = (timeZone?: string) =>
  useSyncExternalStore(everyTenSeconds, () =>
    calendarDay(new Date(), timeZone),
  );

export function ShortWhen({ at }: { at: string }) {
  const time = () => shortTime(at, new Date());
  const shown = useSyncExternalStore(everyTenSeconds, () => time().shown);
  return (
    <time
      dateTime={at}
      title={new Date(at).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "long",
      })}
      className="shrink-0 text-ink-muted text-xs"
    >
      <span aria-hidden>{shown}</span>
      <span className="sr-only">{time().spoken}</span>
    </time>
  );
}
