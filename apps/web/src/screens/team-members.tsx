import type { Project, ProjectId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  managesProject,
  membersQuery,
  meQuery,
  projectById,
  projectsQuery,
} from "../api.ts";
import { useActorNames } from "../names.ts";
import { useComposeProject } from "../shell/command-host.tsx";
import { buttonStyles } from "../ui/button.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { NotFound } from "./not-found.tsx";
import { ProjectTaskHeader } from "./team.tsx";
import { roleLabels } from "./team-settings.tsx";

export function TeamMembersScreen({ id }: { id: ProjectId | undefined }) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project = id && projectById(projects, id);
  if (!project) return <NotFound />;
  return <TeamMembers key={project.id} project={project} />;
}

function TeamMembers({ project }: { project: Project }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const nameOf = useActorNames();
  const [query, setQuery] = useState("");
  useComposeProject(project.id);
  const searched = query.trim().toLowerCase();
  const shown = members
    .filter(({ actor: { deactivatedAt, displayName, handle } }) => {
      const text = `${displayName} @${handle}`.toLowerCase();
      return deactivatedAt === null && text.includes(searched);
    })
    .sort((a, b) => a.actor.displayName.localeCompare(b.actor.displayName));
  const suspended = members
    .filter(({ actor: { deactivatedAt, displayName, handle } }) => {
      const text = `${displayName} @${handle}`.toLowerCase();
      return deactivatedAt !== null && text.includes(searched);
    })
    .sort((a, b) => a.actor.displayName.localeCompare(b.actor.displayName));
  const listOf = (
    title: string,
    kind: "human" | "agent" | null,
    source: typeof shown = shown,
    mutedNames = false,
  ) => {
    const listed = source.filter(
      ({ actor }) => kind === null || actor.kind === kind,
    );
    return listed.length === 0 ? null : (
      <Section title={title}>
        <ul className={rows}>
          {listed.map(({ actor, role }) => (
            <li key={actor.id} className={row}>
              <span className="min-w-0 flex-1 wrap-anywhere">
                {mutedNames ? (
                  <span className="text-ink-muted">{actor.displayName}</span>
                ) : (
                  actor.displayName
                )}
                <span className="text-ink-muted">
                  {actor.ownerId &&
                    ` · agent of ${nameOf(actor.ownerId, "a former member")}`}
                  {` @${actor.handle}`}
                </span>
              </span>
              <span className="whitespace-nowrap">{roleLabels[role]}</span>
            </li>
          ))}
        </ul>
      </Section>
    );
  };
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader project={project} />
      <div className="mx-auto mt-6 grid max-w-3xl grid-cols-1 gap-6">
        <TextField
          label="Search members"
          type="search"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        {managesProject(project, me) ? (
          <Link
            to="/teams/$key/settings/{-$section}"
            params={{ key: project.key, section: "members" }}
            className={`${buttonStyles("secondary")} justify-self-start`}
          >
            Manage members
          </Link>
        ) : null}
        {shown.length + suspended.length === 0 ? (
          <p>No members match.</p>
        ) : null}
        {listOf("People", "human")}
        {listOf("Agents", "agent")}
        {listOf("Suspended", null, suspended, true)}
      </div>
    </div>
  );
}
