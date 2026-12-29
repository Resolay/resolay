import type { Mark, Node } from "prosemirror-model";
import { Fragment, type ReactNode, use } from "react";
import { parseMarkdown } from "./format.ts";
import { LinksAsText, safeHref, taskIdentifierOfUrl } from "./links.ts";
import { marks } from "./schema.ts";

export type MarkdownLookup = {
  origin: string;
  personName: (handle: string) => string | undefined;
  taskLink: (identifier: string) => ReactNode;
  taskReference?:
    | ((identifier: string, teamKey: string) => ReactNode)
    | undefined;
};

const taskNumberPattern =
  /(?<![A-Za-z0-9_@./:#=-])([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9_@/#-]|[.:?][A-Za-z0-9])/g;

function textWithTaskLinks(
  text: string,
  taskReference:
    | ((identifier: string, teamKey: string) => ReactNode)
    | undefined,
): ReactNode {
  if (taskReference === undefined) return text;
  const parts: ReactNode[] = [];
  let consumed = 0;
  for (const match of text.matchAll(taskNumberPattern)) {
    const key = match[1];
    if (key === undefined) continue;
    const linked = taskReference(match[0], key);
    if (linked === null || linked === undefined) continue;
    if (match.index > consumed) parts.push(text.slice(consumed, match.index));
    parts.push(<Fragment key={match.index}>{linked}</Fragment>);
    consumed = match.index + match[0].length;
  }
  if (parts.length === 0) return text;
  if (consumed < text.length) parts.push(text.slice(consumed));
  return parts;
}

export function renderMarkdown(
  markdown: string,
  lookup: MarkdownLookup,
): ReactNode {
  return renderDocument(parseMarkdown(markdown), lookup);
}

export function renderDocument(doc: Node, lookup: MarkdownLookup): ReactNode {
  return blocksOf(doc, lookup);
}

function mapChildren<T>(
  parent: Node,
  render: (child: Node, offset: number) => T,
): T[] {
  const rendered: T[] = [];
  parent.forEach((child, offset) => {
    rendered.push(render(child, offset));
  });
  return rendered;
}

function blocksOf(parent: Node, lookup: MarkdownLookup): ReactNode[] {
  return mapChildren(parent, (child, offset) => (
    <Block key={offset} node={child} lookup={lookup} />
  ));
}

function reachableWhileScrolling(box: HTMLElement | null) {
  if (!box || getComputedStyle(box).overflowX === "hidden") return;
  const resize = new ResizeObserver(() => {
    if (box.scrollWidth > box.clientWidth) box.tabIndex = 0;
    else box.removeAttribute("tabindex");
  });
  resize.observe(box);
  return () => resize.disconnect();
}

function Block({ node, lookup }: { node: Node; lookup: MarkdownLookup }) {
  switch (node.type.name) {
    case "paragraph":
      return <p dir="auto">{inlineOf(node, lookup)}</p>;
    case "heading":
      return (
        <Heading level={node.attrs.level}>{inlineOf(node, lookup)}</Heading>
      );
    case "blockquote":
      return <blockquote>{blocksOf(node, lookup)}</blockquote>;
    case "horizontal_rule":
      return <hr />;
    case "code_block":
      return (
        <pre key={node.textContent} ref={reachableWhileScrolling}>
          <code>{node.textContent}</code>
        </pre>
      );
    case "bullet_list":
      return <ul>{blocksOf(node, lookup)}</ul>;
    case "ordered_list":
      return (
        <ol start={node.attrs.order === 1 ? undefined : node.attrs.order}>
          {blocksOf(node, lookup)}
        </ol>
      );
    case "list_item":
      return node.attrs.checked === null ? (
        <li>{blocksOf(node, lookup)}</li>
      ) : (
        <li data-checked={String(node.attrs.checked)}>
          <label>
            <input type="checkbox" checked={node.attrs.checked} disabled />
          </label>
          <div>{blocksOf(node, lookup)}</div>
        </li>
      );
    case "table":
      return <Table node={node} lookup={lookup} />;
    default:
      return null;
  }
}

function Heading({ level, children }: { level: number; children: ReactNode }) {
  const Tag =
    (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[level - 1] ?? "h6";
  return <Tag dir="auto">{children}</Tag>;
}

function Table({ node, lookup }: { node: Node; lookup: MarkdownLookup }) {
  const rows = mapChildren(node, (row, offset) => ({ row, offset }));
  const [header, ...body] = rows;
  const cells = (row: Node, Cell: "th" | "td") =>
    mapChildren(row, (cell, offset) => (
      <Cell key={offset} style={{ textAlign: cell.attrs.align ?? undefined }}>
        {inlineOf(cell, lookup)}
      </Cell>
    ));
  return (
    <table key={node.textContent} ref={reachableWhileScrolling}>
      {header === undefined ? null : (
        <thead>
          <tr>{cells(header.row, "th")}</tr>
        </thead>
      )}
      {body.length === 0 ? null : (
        <tbody>
          {body.map(({ row, offset }) => (
            <tr key={offset}>{cells(row, "td")}</tr>
          ))}
        </tbody>
      )}
    </table>
  );
}

type Placed = { node: Node; offset: number };
type Run = { link: Mark | null; offset: number; nodes: Placed[] };

function linkRuns(parent: Node): Run[] {
  const runs: Run[] = [];
  parent.forEach((node, offset) => {
    const link = marks.link.isInSet(node.marks) ?? null;
    const last = runs.at(-1);
    const continues =
      last !== undefined &&
      (last.link === link || (link !== null && last.link?.eq(link) === true));
    if (continues) last.nodes.push({ node, offset });
    else runs.push({ link, offset, nodes: [{ node, offset }] });
  });
  return runs;
}

function inlineOf(parent: Node, lookup: MarkdownLookup): ReactNode[] {
  return linkRuns(parent).map(({ link, offset, nodes }) => {
    const content = nodes.map(({ node, offset: at }) => (
      <Inline key={at} node={node} lookup={lookup} insideLink={link !== null} />
    ));
    if (link === null) return <Fragment key={offset}>{content}</Fragment>;
    const identifier = taskIdentifierOfUrl(link.attrs.href, lookup.origin);
    if (identifier !== null) {
      return <bdi key={offset}>{lookup.taskLink(identifier)}</bdi>;
    }
    return (
      <ExternalLink
        key={offset}
        href={link.attrs.href}
        title={link.attrs.title}
      >
        {content}
      </ExternalLink>
    );
  });
}

function ExternalLink({
  href,
  title,
  children,
}: {
  href: string;
  title?: string | null;
  children: ReactNode;
}) {
  const safe = use(LinksAsText) ? null : safeHref(href);
  if (safe === null) return children;
  return (
    <a
      href={safe}
      title={title ?? undefined}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}

function Inline({
  node,
  lookup,
  insideLink,
}: {
  node: Node;
  lookup: MarkdownLookup;
  insideLink: boolean;
}) {
  switch (node.type.name) {
    case "text": {
      const text = node.text ?? "";
      const content =
        insideLink || marks.code.isInSet(node.marks)
          ? text
          : textWithTaskLinks(text, lookup.taskReference);
      return withMarks(content, node.marks);
    }
    case "hard_break":
      return <br />;
    case "mention": {
      const handle: string = node.attrs.handle;
      const name = lookup.personName(handle.toLowerCase());
      return name === undefined ? (
        <bdi dir="ltr">@{handle}</bdi>
      ) : (
        <bdi className="md-mention" title={`@${handle}`}>
          {name}
        </bdi>
      );
    }
    case "image": {
      const label: string = node.attrs.alt || node.attrs.src;
      return withMarks(
        insideLink ? (
          label
        ) : (
          <ExternalLink href={node.attrs.src} title={node.attrs.title}>
            {label}
          </ExternalLink>
        ),
        node.marks,
      );
    }
    default:
      return null;
  }
}

const markTags: Record<string, "em" | "strong" | "s" | "code"> = {
  em: "em",
  strong: "strong",
  strike: "s",
  code: "code",
};

function withMarks(content: ReactNode, applied: readonly Mark[]): ReactNode {
  let wrapped = content;
  for (const mark of applied.toReversed()) {
    const Tag = markTags[mark.type.name];
    if (Tag !== undefined) wrapped = <Tag>{wrapped}</Tag>;
  }
  return wrapped;
}
