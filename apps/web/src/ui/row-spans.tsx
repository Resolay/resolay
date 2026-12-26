import type { TaskSpan } from "@resolay/schema";
import { Link } from "@tanstack/react-router";
import { type MouseEventHandler, useSyncExternalStore } from "react";
import {
  type Axis,
  daysOnAxis,
  type Held,
  type SpanKind,
  startOfAxis,
  stayInWords,
  staysInWords,
  staysOf,
} from "../task-axis.ts";
import type { TaskRowData } from "../task-list.ts";
import { isClosed, startFormat, useHolderWords } from "./elapsed.tsx";
import { everyTenSeconds } from "./when.tsx";

const column = "shrink-0 md:w-1/3 @min-[44rem]/rows:w-2/5";
const looks: Record<SpanKind, string> = {
  agent: "text-accent-text bg-current",
  person:
    "text-ink-muted bg-[repeating-linear-gradient(currentColor_0_2px,transparent_2px_5px)]",
  waits:
    "text-ink bg-[repeating-linear-gradient(135deg,currentColor_0_2px,transparent_2px_6px)]",
  nobody:
    "text-ink-muted bg-[linear-gradient(90deg,currentColor_2px,transparent_2px)] bg-size-[6px_2px] bg-repeat-x bg-center",
};
const legend = [
  ["agent", "With an agent"],
  ["person", "With a person"],
  ["waits", "Waits for a person"],
  ["nobody", "With nobody, or closed"],
] as const;
const dayFormats = {
  7: new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric" }),
  30: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }),
};

const tenSeconds = () => Math.floor(Date.now() / 10_000);
const useNow = () => useSyncExternalStore(everyTenSeconds, tenSeconds) * 10_000;

export const Legend = () => (
  <ul
    aria-hidden
    className="mr-auto flex flex-wrap gap-x-4 gap-y-1 px-2 text-xs max-md:hidden"
  >
    {legend.map(([kind, label]) => (
      <li key={kind} className="flex items-center gap-1.5">
        <span className={`h-3 w-6 forced-color-adjust-none ${looks[kind]}`} />
        {label}
      </li>
    ))}
  </ul>
);

export function AxisMarks({
  days,
  className,
}: Pick<Axis, "days"> & { className: string }) {
  return (
    <li
      aria-hidden
      className={`flex justify-end border-line border-b text-ink-muted text-xs max-md:hidden ${className}`}
    >
      <span className={`relative h-6 leading-6 ${column}`}>
        {daysOnAxis(days, useNow()).map(({ at, left }) => (
          <span
            key={at.getTime()}
            className="absolute whitespace-nowrap border-line border-l pl-1 @max-[44rem]/rows:not-nth-4:hidden @max-[56rem]/rows:odd:hidden"
            style={{ left: `${left * 100}%` }}
          >
            {dayFormats[days].format(at)}
          </span>
        ))}
        <span className="absolute right-0">Now</span>
      </span>
    </li>
  );
}

export function RowSpans({
  row: { task, statusChoices },
  axis: { days, spans },
  id,
  onClick,
}: {
  row: TaskRowData;
  axis: Axis;
  id: string;
  onClick: MouseEventHandler<HTMLAnchorElement>;
}) {
  const now = useNow();
  const start = startOfAxis(days, now);
  const holderWords = useHolderWords();
  const heldIn = ({ statusId, holderId, waiting }: TaskSpan): Held => {
    const closed = isClosed(statusChoices.find(({ id }) => id === statusId));
    const nobody = { holderId: null, kind: "nobody" } as const;
    if (closed) return { ...nobody, who: "Closed" };
    if (!holderId) return { ...nobody, who: "With nobody" };
    const { kind, who, waits } = holderWords(holderId, waiting);
    if (waits) return { holderId, kind: "waits", who: waits };
    return { holderId, kind: kind === "agent" ? "agent" : "person", who };
  };
  const stays = staysOf(spans.get(task.id) ?? [], start, now, heldIn);
  return (
    <>
      <Link
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        aria-hidden
        tabIndex={-1}
        onClick={onClick}
        className={`relative z-10 flex h-full pointer-coarse:pointer-events-none items-center justify-end gap-px overflow-hidden forced-color-adjust-none max-md:hidden md:order-2 ${column}`}
      >
        <span style={{ flexGrow: (stays[0]?.from ?? now) - start }} />
        {stays.map((stay) => (
          <span
            key={stay.from}
            data-span={stay.kind}
            title={`${stayInWords(stay)}${stay.isCut ? "" : `, from ${startFormat.format(stay.from)}`}`}
            className={`h-3 min-w-[3px] basis-0 ${looks[stay.kind]}`}
            style={{ flexGrow: stay.to - stay.from }}
          />
        ))}
      </Link>
      <span id={id} className="sr-only">
        {staysInWords(stays)}
      </span>
      <span
        aria-hidden
        className="wrap-anywhere w-full text-ink-muted text-xs md:hidden"
      >
        {staysInWords(stays.slice(-2))}
      </span>
    </>
  );
}
