import { Fragment } from "prosemirror-model";
import {
  type Command,
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { hits } from "../people-search.ts";
import {
  insertDivider,
  insertTable,
  runAfter,
  toBulletList,
  toChecklist,
  toCodeBlock,
  toHeading,
  toOrderedList,
  toQuote,
} from "./editing.ts";
import { taskUrl } from "./links.ts";
import { marks, nodes, schema } from "./schema.ts";
import { tableActions } from "./table.ts";

export type Trigger = {
  kind: "slash" | "mention";
  query: string;
  from: number;
  to: number;
};

const dismissal = new PluginKey<number | null>("dismissed-trigger");

export const dismissedTriggers = new Plugin<number | null>({
  key: dismissal,
  state: {
    init: () => null,
    apply: (tr, dismissed) => {
      const dismiss: unknown = tr.getMeta(dismissal);
      if (typeof dismiss === "number") return dismiss;
      return dismissed === null ? null : tr.mapping.map(dismissed);
    },
  },
});

export function dismiss(state: EditorState, trigger: Trigger): Transaction {
  return state.tr.setMeta(dismissal, trigger.from);
}

const triggerPattern = /(?:^|\s)([/@])([^\s/@]{0,40})$/;

export function triggerAt(state: EditorState): Trigger | null {
  const { selection } = state;
  if (!selection.empty || !(selection instanceof TextSelection)) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  if (marks.code.isInSet($from.marks())) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, null, "￼");
  const match = triggerPattern.exec(before);
  if (match === null) return null;
  const [, symbol = "", query = ""] = match;
  const from = $from.pos - symbol.length - query.length;
  if (from === dismissal.getState(state)) return null;
  return {
    kind: symbol === "/" ? "slash" : "mention",
    query,
    from,
    to: $from.pos,
  };
}

export type SlashItem = { label: string; keywords: string; command: Command };

export const slashItems: readonly SlashItem[] = [
  { label: "Heading 1", keywords: "h1 title", command: toHeading(1) },
  { label: "Heading 2", keywords: "h2 subtitle", command: toHeading(2) },
  { label: "Heading 3", keywords: "h3", command: toHeading(3) },
  { label: "Bulleted list", keywords: "ul unordered", command: toBulletList },
  { label: "Numbered list", keywords: "ol ordered", command: toOrderedList },
  { label: "Checklist", keywords: "todo task checkbox", command: toChecklist },
  { label: "Quote", keywords: "blockquote", command: toQuote },
  { label: "Code block", keywords: "code pre", command: toCodeBlock },
  { label: "Table", keywords: "grid", command: insertTable },
  {
    label: "Divider",
    keywords: "hr rule line separator",
    command: insertDivider,
  },
];

const matches = (query: string, ...fields: string[]) =>
  fields.some((field) => field.toLowerCase().includes(query.toLowerCase()));

export function slashMatches(query: string, state?: EditorState): SlashItem[] {
  const source =
    state !== undefined && isInTable(state)
      ? tableActions
          .filter((action) => action.command(state))
          .map((action) => ({
            label: action.slashLabel ?? action.label,
            keywords: action.keywords,
            command: action.command,
          }))
      : slashItems;
  return source.filter((item) => matches(query, item.label, item.keywords));
}

export type Person = { handle: string; name: string };
export type TaskOption = { identifier: string; title: string };

export type MentionOption =
  | ({ kind: "person" } & Person)
  | ({ kind: "task" } & TaskOption);

export function mentionMatches(
  query: string,
  people: readonly Person[],
  tasks: readonly TaskOption[],
  limit = 8,
): MentionOption[] {
  const found = hits(people, query, (p) => `${p.name} ${p.handle}`);
  return [
    ...found.map((p) => ({ kind: "person" as const, ...p })),
    ...tasks
      .filter((task) => matches(query, task.identifier, task.title))
      .map((task) => ({ kind: "task" as const, ...task })),
  ].slice(0, limit);
}

export function applySlash(
  state: EditorState,
  trigger: Trigger,
  item: SlashItem,
): Transaction | null {
  return runAfter(state.tr.delete(trigger.from, trigger.to), item.command);
}

export function taskLinkText(identifier: string, origin: string): Fragment {
  return Fragment.from(
    schema.text(identifier, [
      marks.link.create({ href: taskUrl(origin, identifier) }),
    ]),
  );
}

export function applyMention(
  state: EditorState,
  trigger: Trigger,
  option: MentionOption,
  origin: string,
): Transaction {
  const inserted =
    option.kind === "person"
      ? Fragment.from(nodes.mention.create({ handle: option.handle }))
      : taskLinkText(option.identifier, origin);
  const content = inserted.addToEnd(schema.text(" "));
  const tr = state.tr.replaceWith(trigger.from, trigger.to, content);
  return tr.setSelection(
    TextSelection.create(tr.doc, trigger.from + content.size),
  );
}
