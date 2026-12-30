import {
  type DeletedTeam,
  type JoinableTeam,
  joinTeamRoute,
  restoreTeamRoute,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  api,
  deletedTeamsQuery,
  joinableTeamsQuery,
  membersQuery,
  meQuery,
  offlineMessage,
  projectsQuery,
} from "../api.ts";
import {
  focusPageHeading,
  focusTeam,
  useCommandHost,
} from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { PrivateTeamIcon, TeamTile } from "../ui/icons.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import { LeaveTeam } from "./leave-team.tsx";

type ListedTeam = Pick<
  JoinableTeam,
  "key" | "name" | "description" | "visibility"
>;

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
  const name = (
    <>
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
  return (
    <>
      <TeamTile name={team.name} />
      {team.description ? (
        <div className="min-w-0">
          <div className="flex items-center gap-3">{name}</div>
          <p className="wrap-anywhere text-xs text-ink-muted">
            {team.description}
          </p>
        </div>
      ) : (
        name
      )}
    </>
  );
}

function restoredProjects({ ledProjects }: DeletedTeam) {
  return ledProjects
    ? `${ledProjects} ${ledProjects === 1 ? "project" : "projects"} will be restored with this team.`
    : "";
}

function RecentlyDeleted() {
  const client = useQueryClient();
  const { data = [], error, refetch } = useQuery(deletedTeamsQuery);
  const [attempt, setAttempt] = useState<{
    team: DeletedTeam;
    key: string;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const restored = useRef<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const offline = useWriteTrigger();
  const restore = useMutation({
    onError: (error) => {
      if (error.message === offlineMessage && navigator.onLine) void refetch();
    },
    mutationFn: async ({ team, key }: NonNullable<typeof attempt>) => {
      try {
        await api.request(restoreTeamRoute, {
          params: { id: team.id },
          body: { generation: team.generation },
          headers: { "idempotency-key": key },
        });
      } catch (error) {
        if (!isProblem(error) || ![404, 409].includes(error.status))
          throw error;
        if (error.status === 404)
          client.setQueryData(deletedTeamsQuery.queryKey, (teams) =>
            teams?.filter(({ id }) => id !== team.id),
          );
        await refetch();
        setNotice(
          error.status === 404
            ? `${team.name} can no longer be restored.`
            : "The team changed. Review the current list before trying again.",
        );
        setAttempt(null);
        return;
      }
      await Promise.all([
        refetch(),
        client.invalidateQueries({
          queryKey: projectsQuery.queryKey,
          exact: true,
        }),
        client.invalidateQueries(joinableTeamsQuery),
      ]);
      const member = client
        .getQueryData(projectsQuery.queryKey)
        ?.some(({ id, myRole }) => id === team.id && myRole !== null);
      restored.current = member ? team.key : "";
      setAttempt(null);
    },
  });
  return (
    <>
      <span
        role="status"
        className={
          !notice || notice.endsWith(" restored") ? "sr-only" : undefined
        }
      >
        {notice}
      </span>
      {(error || data.length > 0) && (
        <Section title="Recently deleted">
          {error ? (
            <>
              <ErrorAlert error={error} />
              <Button
                className="justify-self-start"
                onClick={() => void refetch()}
              >
                Try again
              </Button>
            </>
          ) : (
            <ul className={rows}>
              {data.map((team) => (
                <li key={team.id} className={`${row} flex-wrap`}>
                  <TeamName team={team} opens={false} />
                  <span className="text-xs text-ink-muted">
                    Restore until <When at={team.deletionDeadline} />{" "}
                    {restoredProjects(team)}
                  </span>
                  <Button
                    className="ml-auto"
                    aria-label={`Restore team ${team.name}`}
                    {...offline}
                    onClick={(event) => {
                      setNotice("");
                      restored.current = null;
                      trigger.current = event.currentTarget;
                      restore.reset();
                      setAttempt({ team, key: idempotencyKey() });
                    }}
                  >
                    Restore team
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
      <Dialog
        open={attempt !== null}
        onOpenChange={(open) => {
          if (!open && !restore.isPending) setAttempt(null);
        }}
      >
        {attempt && (
          <DialogContent
            title={`Restore ${attempt.team.name}?`}
            description={[
              "Previous members, including agents, will regain access. The team will take part in its projects again. Webhooks and channels will stay paused until someone turns them on.",
              restoredProjects(attempt.team),
            ]
              .filter(Boolean)
              .join(" ")}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (restored.current) focusTeam(restored.current);
              else if (
                restored.current === null &&
                trigger.current?.isConnected
              )
                trigger.current.focus();
              else focusPageHeading();
              if (restored.current !== null)
                setNotice(`${attempt.team.name} restored`);
            }}
          >
            <ErrorAlert
              error={
                restore.error?.message === offlineMessage
                  ? new Error(
                      "The restore could not be confirmed. Try again when you're online.",
                    )
                  : restore.error
              }
            />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost" disabled={restore.isPending}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={restore.isPending}
                {...offline}
                onClick={() => restore.mutate(attempt)}
              >
                Restore team
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

export function TeamsScreen() {
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const { data: joinable } = useSuspenseQuery(joinableTeamsQuery);
  const { canCreateTeam, openTeamCreate } = useCommandHost();
  const joined = teams.filter((team) => team.myRole !== null);
  const { data: me } = useSuspenseQuery(meQuery);
  const hint =
    me.role === "admin"
      ? "You can join any private team. Members will see that you joined."
      : "Ask a team owner to add you to their private team.";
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
      <RecentlyDeleted />
      <Section title="Teams you can join">
        <p className="text-ink-muted">{hint}</p>
        {joinable.length === 0 ? (
          <>
            <p className="text-ink-muted">There is no other team to join.</p>
            {canCreateTeam && (
              <Button className="justify-self-start" onClick={openTeamCreate}>
                Create team
              </Button>
            )}
          </>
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
