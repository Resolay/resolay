import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { taskTitleQuery } from "../api.ts";
import { excerptOf, parseMarkdown } from "../markdown/format.ts";
import { type MarkdownLookup, renderDocument } from "../markdown/render.tsx";
import { usePersonNames } from "../names.ts";

export function MarkdownView({ source }: { source: string }) {
  const doc = useMemo(() => parseMarkdown(source), [source]);
  const lookup: MarkdownLookup = {
    origin: window.location.origin,
    personName: usePersonNames(),
    taskLink: (identifier) => <TaskLink identifier={identifier} />,
  };
  return <div className="markdown">{renderDocument(doc, lookup)}</div>;
}

export function MarkdownExcerpt({ source }: { source: string }) {
  return excerptOf(source, usePersonNames());
}

function TaskLink({ identifier }: { identifier: string }) {
  const { data: title } = useQuery(taskTitleQuery(identifier));
  return (
    <Link to="/tasks/$identifier" params={{ identifier }} className="md-task">
      <span className="font-mono text-xs text-ink-muted">{identifier}</span>
      {title === undefined ? null : ` ${title}`}
    </Link>
  );
}
