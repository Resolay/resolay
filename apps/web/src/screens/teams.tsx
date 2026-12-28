import { type JoinableTeam, joinTeamRoute } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  api,
  joinableTeamsQuery,
  membersQuery,
  projectsQuery,
} from "../api.ts";
import { focusTeam } from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { PrivateTeamIcon, TeamTile } from "../ui/icons.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { LeaveTeam } from "./leave-team.tsx";

type ListedTeam = Pick<JoinableTeam, "key" | "name" | "visibility">;

export function JoinTeam({ team }: { team: ListedTeam }) {
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const join = useInvalidatingWrite(
    [
      projectsQuery.queryKey,
      joinableTeamsQuery.queryKey,
      membersQuery(team.key).queryKey,
    ],
    () => api.request(joinTeamRoute, { params: { key: team.key } }),
  );
  const joined = useRef(false);
  const submit = () =>
    join.mutateAsync().then(
      () => {
        joined.current = true;
        setConfirming(false);
        focusTeam(team.key, trigger.current);
      },
      () => {},
    );
  const asksFirst = team.visibility === "private";
  const open = confirming || join.isError;
  return (
    <Dialog
      open={open}
      onOpenChange={(opened) => {
        if (join.isPending) return;
        setConfirming(opened);
        if (!opened) join.reset();
      }}
    >
      <Button
        ref={trigger}
        aria-label={`Join ${team.name}`}
        disabled={join.isPending}
        onClick={() => (asksFirst ? setConfirming(true) : void submit())}
      >
        Join
      </Button>
      {open ? (
        <DialogContent
          title={`Join ${team.name}?`}
          {...(asksFirst
            ? { description: "Members will see that you joined." }
            : {})}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (joined.current) focusTeam(team.key, trigger.current);
            else trigger.current?.focus();
          }}
        >
          <ErrorAlert error={join.error} />
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="ghost" disabled={join.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={join.isPending}
              onClick={() => void submit()}
            >
              Join
            </Button>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function TeamName({ team, opens }: { team: ListedTeam; opens: boolean }) {
  return (
    <>
      <TeamTile name={team.name} />
      {opens ? (
        <Link
          to="/teams/$key"
          params={{ key: team.key }}
          data-team={team.key}
          preload={false}
          className="min-w-0 wrap-anywhere font-medium hover:underline"
        >
          {team.name}
        </Link>
      ) : (
        <span className="min-w-0 wrap-anywhere font-medium">{team.name}</span>
      )}
      <span className="font-mono text-xs text-ink-muted">{team.key}</span>
      {team.visibility === "private" && <PrivateTeamIcon label="Private" />}
    </>
  );
}

export function TeamsScreen() {
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const { data: joinable } = useSuspenseQuery(joinableTeamsQuery);
  const joined = teams.filter((team) => team.myRole !== null);
  const hint = "Ask a team owner to add you to their private team.";
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <h1 className="text-xl font-semibold tracking-tight">Teams</h1>
      <Section title="Your teams">
        {joined.length === 0 ? (
          <p className="text-ink-muted">You have not joined a team.</p>
        ) : (
          <ul className={rows}>
            {joined.map((team) => (
              <li key={team.id} className={row}>
                <TeamName team={team} opens />
                <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
                  <Link
                    to="/teams/$key"
                    params={team}
                    aria-label={`Open ${team.name}`}
                    preload={false}
                  >
                    Open
                  </Link>
                  <Link
                    to="/teams/$key/active"
                    params={team}
                    aria-label={`Open active tasks for ${team.name}`}
                  >
                    Open active tasks
                  </Link>
                  <LeaveTeam team={team} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Teams you can join">
        <p className="text-ink-muted">{hint}</p>
        {joinable.length === 0 ? (
          <p className="text-ink-muted">There is no other team to join.</p>
        ) : (
          <ul className={rows}>
            {joinable.map((team) => (
              <li key={team.id} className={row}>
                <TeamName
                  team={team}
                  opens={teams.some(({ id }) => id === team.id)}
                />
                <span className="ml-auto">
                  <JoinTeam team={team} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
