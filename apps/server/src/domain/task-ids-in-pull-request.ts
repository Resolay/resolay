import type { PullRequestLinkKind } from "@resolay/schema";
import { markdownReader, type Token } from "./tasks.ts";

export type NamedKind = PullRequestLinkKind | "skip";
export type TaskNames = ReadonlyMap<string, NamedKind>;

export const automaticLinksAtMost = 10;
export const namesReadAtMost = 100;
const descriptionReadAtMost = 16_384;

const strongestFirst: NamedKind[] = [
  "skip",
  "closes",
  "contributes",
  "relates",
];
const end = "(?![A-Za-z0-9]|[.-][0-9]+(?![A-Za-z0-9]))";
const inBranch = new RegExp(
  `(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8}${end}`,
  "g",
);
const name = `(?<![A-Za-z0-9-])[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}${end}`;
const gap = "[ \\t]*";
const separator = `(?:${gap}[,&]${gap}(?:and[ \\t]+)?|[ \\t]+and[ \\t]+)`;
const words = [
  "(?<skip>skip|ignore)",
  "(?<closes>clos(?:e|es|ed|ing)|fix(?:es|ed|ing)?|resolv(?:e|es|ed|ing)|complet(?:e|es|ed|ing)|implement(?:s|ed|ing)?)",
  "(?<contributes>refs?|references|part of|contributes to|towards?)",
  "(?<relates>(?:relates|related) to)",
].join("|");
const inText = new RegExp(
  `(?:(?<![A-Za-z0-9-])(?:${words})(?:${gap}:${gap}|[ \\t]+))?(?<names>${name}(?:${separator}${name})*)`,
  "gi",
);
const eachName = new RegExp(name, "g");
const address = /https?:\/\/[^\s\u0085<>()[\],]+/gi;
const unquotedValue = /=[^"'=<>`]*/g;
const wideSpace = /[^\S \t\r\n\f\v]/g;
const markdown = markdownReader(true);

function descriptionTokens(description: string): Token[] {
  const start = description
    .slice(0, descriptionReadAtMost)
    .replace(unquotedValue, (value) => value.replace(wideSpace, "\u0085"));
  const tokens = markdown.parse(start, {});
  if (description.length > descriptionReadAtMost) {
    tokens.splice(tokens.findLastIndex(({ type }) => type === "inline"));
  }
  return tokens;
}

export function keepStrongest<Key>(
  kinds: Map<Key, NamedKind>,
  key: Key,
  kind: NamedKind,
): void {
  const known = kinds.get(key) ?? kind;
  kinds.set(
    key,
    strongestFirst.find((each) => each === known || each === kind) ?? kind,
  );
}

export function taskNamesIn(
  texts: { branch: string; title: string; description: string | null },
  publicUrl: URL,
): TaskNames {
  const kinds = new Map<string, NamedKind>();
  const tasks = new URL("/tasks/", publicUrl).href;
  const taskAt = (url: string) =>
    url.startsWith(tasks)
      ? url.slice(tasks.length).replace(/[/?#].*/, "")
      : null;
  const proseOf = (tokens: readonly Token[]): string => {
    let hidden = 0;
    let prose = "";
    for (const token of tokens) {
      const { type, nesting, content, children } = token;
      const task = taskAt(`${token.attrGet("href")}`);
      const leaves = type === "link_close" && hidden > 0;
      if (type.startsWith("blockquote") || task || leaves) hidden += nesting;
      if (nesting !== 0) prose += ` ${task ?? ""} `;
      else if (hidden === 0)
        prose += type === "text" ? content : `${proseOf(children ?? [])}|`;
    }
    return prose;
  };
  const read = (text: string, bare: NamedKind | null) => {
    const plain = text
      .replace(address, (url) => taskAt(url) ?? "|")
      .replace(/[*_[\]]/g, " ");
    for (const { groups = {} } of plain.matchAll(inText)) {
      const kind = strongestFirst.find((each) => groups[each]) ?? bare;
      for (const [found] of (groups.names ?? "").matchAll(eachName)) {
        if (kind) keepStrongest(kinds, found, kind);
      }
    }
  };
  for (const [found] of texts.branch.matchAll(inBranch)) {
    keepStrongest(kinds, found.toUpperCase(), "closes");
  }
  read(texts.title, "closes");
  read(proseOf(descriptionTokens(texts.description ?? "")), null);
  return kinds;
}
