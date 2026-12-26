import type { ActorId, TaskSpan } from "@resolay/schema";
import { duration } from "./elapsed.ts";

const day = 24 * 60 * 60 * 1000;

export type AxisDays = 7 | 30;
export type Axis = {
  days: AxisDays;
  spans: ReadonlyMap<string, readonly TaskSpan[] | undefined>;
};
export type SpanKind = "agent" | "person" | "waits" | "nobody";
export type Held = { holderId: ActorId | null; kind: SpanKind; who: string };
export type Stay = Held & { from: number; to: number; isCut: boolean };

export const clock = () => Math.floor(Date.now() / 10_000) * 10_000;

export const startOfAxis = (days: AxisDays, now: number) => now - days * day;

export function staysOf(
  spans: readonly TaskSpan[],
  start: number,
  now: number,
  heldIn: (span: TaskSpan) => Held,
): Stay[] {
  const stays: Stay[] = [];
  for (const span of spans) {
    const from = Date.parse(span.from);
    const isCut = from <= start;
    const to = span.to === null ? Math.max(now, from) : Date.parse(span.to);
    if (isCut && to < start + 60_000) continue;
    const held = heldIn(span);
    const last = stays.at(-1);
    if (last?.holderId === held.holderId && last.who === held.who) last.to = to;
    else stays.push({ ...held, from: isCut ? start : from, to, isCut });
  }
  return stays;
}

export const stayInWords = ({ who, from, to, isCut }: Stay) =>
  `${who} ${isCut ? "for more than " : ""}${duration(to - from)}`;

export const staysInWords = (stays: readonly Stay[]) =>
  stays
    .map(stayInWords)
    .map((words, index) =>
      index === 0 ? words : words.charAt(0).toLowerCase() + words.slice(1),
    )
    .join(", then ");

export function daysOnAxis(days: AxisDays, now: number) {
  const start = startOfAxis(days, now);
  const today = new Date(now);
  const step = days === 7 ? 1 : 5;
  return Array.from({ length: days / step }, (_, index) => {
    const at = new Date(today);
    at.setHours(0, 0, 0, 0);
    at.setDate(at.getDate() - index * step);
    const left = (at.getTime() - start) / (now - start);
    return { at, left, isMajor: index > 0 && index % 2 === 0 };
  }).filter(({ left }) => left > 0.1 && left < 0.9);
}
