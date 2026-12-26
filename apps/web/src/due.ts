export type Due = "overdue" | "soon" | "later";

export function calendarDay(now: Date, timeZone?: string): string {
  return now.toLocaleDateString("sv-SE", { timeZone });
}

export function dueOf(dueOn: string, today: string, finished: boolean): Due {
  const days = (Date.parse(dueOn) - Date.parse(today)) / 86_400_000;
  if (finished || days > 7) return "later";
  return days < 0 ? "overdue" : "soon";
}

export function shortDay(dueOn: string, today: string): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: dueOn.slice(0, 4) === today.slice(0, 4) ? undefined : "numeric",
  }).format(Date.parse(dueOn));
}
