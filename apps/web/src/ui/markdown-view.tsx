import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { taskTitleQuery } from "../api.ts";
import { type MarkdownLookup, renderMarkdown } from "../markdown/render.tsx";
import { usePersonNames } from "../names.ts";

export function MarkdownView({ source }: { source: string }) {
  const lookup: MarkdownLookup = {
    origin: window.location.origin,
    personName: usePersonNames(),
    taskLink: (identifier) => <TaskLink identifier={identifier} />,
  };
  return <div className="markdown">{renderMarkdown(source, lookup)}</div>;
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
