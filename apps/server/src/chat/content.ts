import type { ChatEventType, Event } from "@resolay/schema";

export type ChatEvent = Extract<Event, { type: ChatEventType }>;
type EventOf<Type extends ChatEventType> = Extract<ChatEvent, { type: Type }>;

export type LinkedTask = {
  task: { identifier: string; title: string };
  taskUrl: string;
};

export type ChatNotice = LinkedTask & {
  event: ChatEvent;
  writer: string;
};

export type Segment = { text: string } | { text: string; href: string };

export const connectedLine: Segment[] = [
  { text: "Resolay is connected to this channel." },
];

export type Content = {
  line: Segment[];
  excerpt: Segment[] | null;
};

type ChatContent = Content & { color: number };

const colors = { focus: 0x4170e9, inkMuted: 0x5d5d65, inkFaint: 0x91919b };

const closings = {
  completed: { field: "completedAt", color: colors.focus },
  canceled: { field: "canceledAt", color: colors.inkFaint },
} as const;
type Closing = keyof typeof closings;
const closingNames = Object.keys(closings) as Closing[];

export function closedBy({
  data,
}: Pick<EventOf<"task.updated">, "data">): Closing | null {
  return (
    closingNames.find((closing) => {
      const { field } = closings[closing];
      return data.previous[field] === null && data.object[field] !== null;
    }) ?? null
  );
}

export type Phrase = {
  around: [before: string, after: string];
  body: string | null;
};

type Phrasing<Type extends ChatEventType> = (
  event: EventOf<Type>,
  writer: string,
) => Phrase & { color: number };

const phrasings: { [Type in ChatEventType]: Phrasing<Type> } = {
  "task.created": (_, writer) => ({
    around: [`${writer} created`, ""],
    color: colors.inkMuted,
    body: null,
  }),
  "task.assigned": ({ data }, writer) => ({
    around: data.assignee.current
      ? [`${writer} assigned`, ` to ${data.assignee.current.displayName}`]
      : [`${writer} unassigned`, ""],
    color: colors.focus,
    body: data.handoff?.body ?? null,
  }),
  "task.delegated": ({ data }, writer) => ({
    around: data.delegate.current
      ? [`${writer} delegated`, ` to ${data.delegate.current.displayName}`]
      : [
          `${writer} handed`,
          data.assignee ? ` back to ${data.assignee.displayName}` : " back",
        ],
    color: colors.focus,
    body: data.handoff?.body ?? null,
  }),
  "task.unblocked": () => ({
    around: ["", " is unblocked"],
    color: colors.focus,
    body: null,
  }),
  "task.children_resolved": () => ({
    around: ["All sub-tasks of", " are resolved"],
    color: colors.focus,
    body: null,
  }),
  "task.updated": (event, writer) => {
    const closing = closedBy(event);
    if (closing === null) {
      throw new Error(
        "Only a task.updated that completes or cancels the task is a chat event.",
      );
    }
    return {
      around: [`${writer} ${closing}`, ""],
      color: closings[closing].color,
      body: null,
    };
  },
  "comment.created": ({ data }, writer) => ({
    around: [`${writer} commented on`, ""],
    color: colors.inkMuted,
    body: data.object.body,
  }),
};

const excerptCodePoints = 500;

function excerptOf(body: string, taskUrl: string): Segment[] {
  if (body.length <= excerptCodePoints) return [{ text: body }];
  let kept = 0;
  let end = 0;
  for (const codePoint of body) {
    if (kept === excerptCodePoints) {
      return [{ text: body.slice(0, end) }, { text: "…", href: taskUrl }];
    }
    kept += 1;
    end += codePoint.length;
  }
  return [{ text: body }];
}

export function phrasedContent(
  { around: [before, after], body }: Phrase,
  { task, taskUrl }: LinkedTask,
): Content {
  return {
    line: [
      ...(before ? [{ text: `${before} ` }] : []),
      { text: task.identifier, href: taskUrl },
      { text: ` ${task.title}${after}` },
    ],
    excerpt: body?.trim() ? excerptOf(body, taskUrl) : null,
  };
}

export function chatContent({
  event,
  writer,
  ...linked
}: ChatNotice): ChatContent {
  const phrasing = phrasings[event.type] as Phrasing<ChatEventType>;
  const { color, ...phrase } = phrasing(event, writer);
  return { ...phrasedContent(phrase, linked), color };
}

export function renderSegments(
  segments: Segment[],
  {
    text,
    link,
  }: {
    text: (text: string) => string;
    link: (text: string, href: string) => string;
  },
): string {
  return segments
    .map((segment) =>
      "href" in segment
        ? link(text(segment.text), segment.href)
        : text(segment.text),
    )
    .join("");
}

function firstCodePoints(segments: Segment[], count: number): Segment[] {
  let left = count;
  return segments.flatMap((segment) => {
    const kept = Array.from(segment.text).slice(0, left);
    left -= kept.length;
    return kept.length > 0 ? [{ ...segment, text: kept.join("") }] : [];
  });
}

export function renderWithin(
  segments: Segment[],
  render: (segments: Segment[]) => string,
  limit: number,
  measure: (rendered: string) => number = (rendered) => rendered.length,
): string {
  const whole = render(segments);
  if (measure(whole) <= limit) return whole;
  const cutTo = (kept: number) =>
    render([...firstCodePoints(segments, kept), { text: "…" }]);
  let fits = 0;
  let tooLong = Array.from(segments.map(({ text }) => text).join("")).length;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (measure(cutTo(middle)) <= limit) fits = middle;
    else tooLong = middle;
  }
  return cutTo(fits);
}
