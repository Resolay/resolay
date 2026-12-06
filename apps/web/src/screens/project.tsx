import { useSuspenseQuery } from "@tanstack/react-query";
import { projectsQuery } from "../api.ts";
import { NotFound } from "./not-found.tsx";

export function ProjectScreen({ projectKey }: { projectKey: string }) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project = projects.find((each) => each.key === projectKey);
  if (!project) return <NotFound />;
  return (
    <div className="mx-auto max-w-5xl px-6 py-6">
      <p className="font-mono text-xs text-ink-muted">{project.key}</p>
      <h1 className="mt-1 text-base font-semibold">{project.name}</h1>
    </div>
  );
}
