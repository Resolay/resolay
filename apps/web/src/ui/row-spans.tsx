import type { TaskSpan } from "@resolay/schema";
import { Link } from "@tanstack/react-router";
import { type MouseEventHandler, useSyncExternalStore } from "react";
import {
  type Axis,
  clock,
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

const column =
  "relative md:@max-[60rem]/rows:absolute md:@max-[60rem]/rows:right-2 md:@max-[60rem]/rows:left-5 @min-[60rem]/rows:col-start-6";
const systemColor =
  "forced-color-adjust-none forced-colors:text-[color:CanvasText]";
const looks: Record<SpanKind, string> = {
  agent: "text-accent-text bg-current",
  person:
    "text-ink-muted bg-[repeating-linear-gradient(currentColor_0_2px,transparent_2px_5px)]",
  waits:
    "text-ink bg-[repeating-linear-gradient(135deg,currentColor_0_2px,transparent_2px_6px)]",
  nobody:
    "text-ink-muted bg-[linear-gradient(90deg,currentColor_2px,transparent_2px)] bg-size-[6px_2px] bg-repeat-x bg-left",
};
const legend = [
  ["agent", "With an agent"],
  ["person", "With a person"],
  ["waits", "Waits for a person"],
  ["nobody", "Unassigned, not started, or closed"],
] as const;
const dayFormats = {
  7: new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric" }),
  30: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }),
};

const useNow = () => useSyncExternalStore(everyTenSeconds, clock);

export const Legend = () => (
  <ul
    aria-hidden
    className="mr-auto flex flex-wrap gap-x-4 gap-y-1 px-2 text-xs max-md:hidden"
  >
    {legend.map(([kind, label]) => (
      <li key={kind} className="flex items-center gap-1.5">
        <span className={`h-3 w-6 ${systemColor} ${looks[kind]}`} />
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
      className={`relative col-span-full h-6 border-line border-b text-ink-muted text-xs max-md:hidden @min-[60rem]/rows:grid @min-[60rem]/rows:grid-cols-subgrid ${className}`}
    >
      <span className={`@container/axis h-6 leading-6 ${column}`}>
        {daysOnAxis(days, useNow()).map(({ at, left, isMajor }) => (
          <span
            key={at.getTime()}
            className={`absolute -translate-x-full whitespace-nowrap border-line border-r pr-0.5 ${isMajor ? "" : "@max-[22rem]/axis:hidden"}`}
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
  row: { task },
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
  const heldIn = ({ statusType, holderId, waiting }: TaskSpan): Held => {
    const nobody = { holderId: null, kind: "nobody" } as const;
    if (isClosed(statusType)) return { ...nobody, who: "Closed" };
    const { kind, who, waits } = holderWords(holderId, waiting);
    if (holderId && waits) return { holderId, kind: "waits", who: waits };
    if (statusType !== "started" && statusType !== null)
      return {
        ...nobody,
        holderId,
        who: holderId ? `Not started (${who})` : "Not started",
      };
    if (!holderId) return { ...nobody, who: "Unassigned" };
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
        className={`z-10 flex h-3 pointer-coarse:pointer-events-none items-center justify-end gap-px overflow-hidden max-md:hidden md:@max-[60rem]/rows:top-[2.375rem] ${column}`}
      >
        <span style={{ flexGrow: (stays[0]?.from ?? now) - start }} />
        {stays.map((stay) => (
          <span
            key={stay.from}
            data-span={stay.kind}
            title={`${stayInWords(stay)}${stay.isCut ? "" : `, from ${startFormat.format(stay.from)}`}`}
            className={`h-3 min-w-[3px] basis-0 ${systemColor} ${looks[stay.kind]}`}
            style={{ flexGrow: stay.to - stay.from }}
          />
        ))}
      </Link>
      {stays.length > 0 && (
        <span
          id={id}
          aria-hidden
          className="col-span-full row-start-2 block w-full min-w-0 wrap-anywhere text-ink-muted text-xs md:hidden md:pt-0.5 md:pb-1 md:transition-none md:group-has-focus-visible/row:block md:in-[ul:active]:[transition:display_0s_86400s_allow-discrete]"
        >
          {staysInWords(stays)}
        </span>
      )}
    </>
  );
}
