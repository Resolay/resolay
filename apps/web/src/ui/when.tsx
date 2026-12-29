import { useSyncExternalStore } from "react";
import { shortTime } from "../activity.ts";
import { calendarDay, shortDay } from "../due.ts";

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

let tick = 0;
const renewals = new Set<() => void>();
setInterval(() => {
  tick += 1;
  renewals.forEach((renew) => void renew());
}, 10_000);

export function everyTenSeconds(renew: () => void) {
  renewals.add(renew);
  return () => void renewals.delete(renew);
}

export function useClock(): number {
  useSyncExternalStore(everyTenSeconds, () => tick);
  return Date.now();
}

export const useToday = (timeZone?: string) =>
  useSyncExternalStore(everyTenSeconds, () =>
    calendarDay(new Date(), timeZone),
  );

export function SnoozedUntil({ id, at }: { id: string; at: string }) {
  const [end, today] = [new Date(at), useToday()];
  const day = calendarDay(end);
  const nights = (Date.parse(day) - Date.parse(today)) / 86_400_000;
  const time = end.toLocaleTimeString(undefined, { timeStyle: "short" });
  const later = nights === 1 ? "tomorrow" : shortDay(day, today);
  return (
    <span
      id={id}
      title={shownTime(at)}
      className="relative z-10 shrink-0 whitespace-nowrap text-ink-muted text-xs md:order-1"
    >
      Snoozed until {nights ? later : time}
    </span>
  );
}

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
