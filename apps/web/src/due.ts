export type Due = "overdue" | "soon" | "later";

const pad = (n: number) => `${n}`.padStart(2, "0");
const short = (year?: "numeric") =>
  new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year,
  });
const [sameYear, otherYear] = [short(), short("numeric")];

export const calendarDay = (now: Date, timeZone?: string): string =>
  timeZone
    ? now.toLocaleDateString("sv-SE", { timeZone })
    : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

export function dueOf(dueOn: string, today: string, finished: boolean): Due {
  const days = (Date.parse(dueOn) - Date.parse(today)) / 86_400_000;
  if (finished || days > 7) return "later";
  return days < 0 ? "overdue" : "soon";
}

export function shortDay(dueOn: string, today: string): string {
  return (
    dueOn.slice(0, 4) === today.slice(0, 4) ? sameYear : otherYear
  ).format(Date.parse(dueOn));
}
