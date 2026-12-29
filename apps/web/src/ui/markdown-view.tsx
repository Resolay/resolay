import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { use, useMemo } from "react";
import { projectsQuery, taskTitleQuery } from "../api.ts";
import { excerptOf, parseMarkdown } from "../markdown/format.ts";
import { LinksAsText } from "../markdown/links.ts";
import { type MarkdownLookup, renderDocument } from "../markdown/render.tsx";
import { usePersonNames } from "../names.ts";

export function MarkdownView({ source }: { source: string }) {
  const doc = useMemo(() => parseMarkdown(source), [source]);
  const asText = use(LinksAsText);
  const { data: projects } = useQuery(projectsQuery);
  const teamKeys = useMemo(
    () => new Set<string>(projects?.map(({ key }) => key)),
    [projects],
  );
  const lookup: MarkdownLookup = {
    origin: window.location.origin,
    personName: usePersonNames(),
    taskLink: (id) => (asText ? id : <TaskLink identifier={id} />),
    taskReference:
      asText || teamKeys.size === 0
        ? undefined
        : (identifier, key) =>
            teamKeys.has(key) ? (
              <Link to="/tasks/$identifier" params={{ identifier }}>
                {identifier}
              </Link>
            ) : null,
  };
  return <div className="markdown">{renderDocument(doc, lookup)}</div>;
}

export function MarkdownExcerpt({ source }: { source: string }) {
  return <bdi>{excerptOf(source, usePersonNames())}</bdi>;
}

function TaskLink({ identifier }: { identifier: string }) {
  const { data: title } = useQuery(taskTitleQuery(identifier));
  return (
    <Link to="/tasks/$identifier" params={{ identifier }} className="md-task">
      <span className="font-mono text-xs text-ink-muted">{identifier}</span>
      {title === undefined ? null : [" ", <bdi key={title}>{title}</bdi>]}
    </Link>
  );
}
