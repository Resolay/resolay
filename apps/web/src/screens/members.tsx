import {
  createInviteRoute,
  deleteInviteRoute,
  listOutcomesRoute,
  listTasksRoute,
  resetUserTotpRoute,
  type UpdateUser,
  type User,
  updateUserRoute,
  type WorkspaceRole,
  type WorkspaceRoleWithOwner,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  type QueryKey,
  queryOptions,
  type UseQueryResult,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useRef,
  useState,
} from "react";
import {
  actorsQuery,
  api,
  invitesQuery,
  membersQuery,
  meQuery,
  projectChatIntegrationsQuery,
  projectsQuery,
  usersQuery,
  webhooksQuery,
  workspaceQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import {
  actionLabels,
  actionsOf,
  everyMember,
  filterMembers,
  type MemberAction,
  type MemberFilter,
  type MemberRow,
  type MemberStatus,
  memberRowsOf,
  nameOf,
  roleLabels,
  roleOf,
  statusLabels,
  withoutTwoFactor,
} from "../members.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { rows, Section } from "../ui/section.tsx";
import { ShownOnce } from "../ui/shown-once.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import { webhookStatusOf } from "../webhooks.ts";
import { NotFound } from "./not-found.tsx";

export async function loadMembers(queryClient: QueryClient): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(usersQuery),
    queryClient.ensureQueryData(invitesQuery),
    queryClient.ensureQueryData(workspaceQuery),
  ]);
}

export function MembersScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <Members me={me} /> : <NotFound />;
}

type Choice<Value extends string> = { value: Value; label: string };

const roleChoices: readonly Choice<MemberFilter["role"]>[] = [
  { value: "any", label: "All roles" },
  { value: "owner", label: roleLabels.owner },
  { value: "admin", label: roleLabels.admin },
  { value: "member", label: roleLabels.member },
];

const statusChoices: readonly Choice<MemberFilter["status"]>[] = [
  { value: "any", label: "All statuses" },
  { value: "active", label: statusLabels.active },
  { value: "suspended", label: statusLabels.suspended },
  { value: "pending", label: statusLabels.pending },
];

const roleOptions: readonly Choice<WorkspaceRole>[] = [
  { value: "member", label: roleLabels.member },
  { value: "admin", label: roleLabels.admin },
];

function ChoiceField<Value extends string>({
  choices,
  value,
  onChange,
  ...field
}: Omit<ComponentProps<typeof SelectField>, "value" | "onChange"> & {
  choices: readonly Choice<Value>[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <SelectField
      value={value}
      onChange={(event) => {
        const chosen = choices.find(
          (choice) => choice.value === event.currentTarget.value,
        );
        if (chosen !== undefined) onChange(chosen.value);
      }}
      {...field}
    >
      {choices.map((choice) => (
        <option key={choice.value} value={choice.value}>
          {choice.label}
        </option>
      ))}
    </SelectField>
  );
}

function Members({ me }: { me: User }) {
  const { data: users } = useSuspenseQuery(usersQuery);
  const { data: invites } = useSuspenseQuery(invitesQuery);
  const [filter, setFilter] = useState(everyMember);
  const [suspendedId, setSuspendedId] = useState<User["id"]>();
  const suspended = users.find(
    (user) => user.id === suspendedId && user.deactivatedAt !== null,
  );
  const shown = filterMembers(memberRowsOf(users, invites, me), filter);
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Members</h1>
      </header>
      <Section title="Members and invites">
        <div className="@container grid gap-3">
          {suspended && <OpenAssignments user={suspended} />}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 basis-full @xl:basis-48">
              <TextField
                label="Search"
                type="search"
                placeholder="Search by name or email"
                autoComplete="off"
                spellCheck={false}
                value={filter.query}
                onChange={(event) =>
                  setFilter({ ...filter, query: event.currentTarget.value })
                }
              />
            </div>
            <ChoiceField
              label="Role"
              choices={roleChoices}
              value={filter.role}
              onChange={(role) => setFilter({ ...filter, role })}
            />
            <ChoiceField
              label="Status"
              choices={statusChoices}
              value={filter.status}
              onChange={(status) => setFilter({ ...filter, status })}
            />
            <InviteDialog />
          </div>
          {shown.length === 0 ? (
            <p className="text-[13px] text-ink-muted">No members match.</p>
          ) : (
            <MembersTable
              shown={shown}
              onSuspend={(u) => setSuspendedId(u.id)}
            />
          )}
        </div>
      </Section>
    </div>
  );
}

const cell = "px-2 py-2 font-normal @xl:px-3";
const wideOnly = "hidden @xl:table-cell";

const statusTones: Record<MemberStatus, string> = {
  active: "text-ink",
  suspended: "text-ink-muted",
  pending: "text-ink-muted",
};

function keyOf(row: MemberRow): string {
  return row.kind === "person" ? row.user.id : row.invite.id;
}

type OnSuspend = { onSuspend: (user: User) => void };

function OpenAssignments({ user }: { user: User }) {
  const suspended = user.deactivatedAt !== null;
  const { data: teams } = useQuery(projectsQuery);
  const { data, error } = useQuery({
    queryKey: ["tasks", "open-assignments", user.id, user.deactivatedAt],
    queryFn: ({ signal }) =>
      Promise.all([
        api.requestAll(listTasksRoute, {
          query: { assignee: user.id, open: "true", limit: 200 },
          signal,
        }),
        ...(["false", "true"] as const).map((archived) =>
          api.requestAll(listOutcomesRoute, {
            query: { archived, limit: 200 },
            signal,
          }),
        ),
      ] as const),
  });
  if (error) return <ErrorAlert error={error} />;
  if (!data) return <p role="status">Checking tasks and projects…</p>;
  const [tasks, ...projects] = data;
  const led = projects.flat().filter(({ leadId }) => leadId === user.id).length;
  const byTeam = Map.groupBy(suspended ? tasks : [], (task) => task.projectId);
  const summary = `${suspended ? "Still assigned" : "Assigned"} to ${user.displayName} · ${tasks.length} open task${tasks.length === 1 ? "" : "s"} you can read. ${suspended ? "Still leads" : "Leads"} ${led} project${led === 1 ? "" : "s"} you can read.`;
  return (
    <div className="grid justify-items-start gap-1 text-[13px] [&_a]:underline">
      <p role="status">{summary}</p>
      {teams?.map((team) => {
        const tasks = byTeam.get(team.id);
        if (!tasks) return null;
        const statuses = new Set(tasks.map((task) => task.statusId));
        const search = { assignee: user.id, status: [...statuses].join(",") };
        return (
          <Link key={team.id} to="/teams/$key" params={team} search={search}>
            Open tasks in {team.name}
          </Link>
        );
      })}
    </div>
  );
}

function MembersTable({
  shown,
  onSuspend,
}: { shown: readonly MemberRow[] } & OnSuspend) {
  return (
    <div className={`${rows} overflow-x-auto`}>
      <table aria-label="Members" className="w-full text-left text-[13px]">
        <thead className="text-xs text-ink-muted">
          <tr className="border-line border-b">
            <th className={cell}>Name</th>
            <th className={cell}>Role</th>
            <th className={cell}>Status</th>
            <th className={`${cell} ${wideOnly}`}>Two-factor</th>
            <th className={`${cell} ${wideOnly}`}>Joined</th>
            <th className={cell}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr
              key={keyOf(row)}
              className="border-line border-b align-top last:border-b-0"
            >
              <td className={`${cell} wrap-anywhere`}>
                <Name row={row} />
              </td>
              <td className={cell}>{roleLabels[roleOf(row)]}</td>
              <td className={`${cell} ${statusTones[row.status]}`}>
                {statusLabels[row.status]}
              </td>
              <td className={`${cell} ${wideOnly}`}>
                {row.kind === "person"
                  ? row.user.totpEnabled
                    ? "On"
                    : "Off"
                  : null}
              </td>
              <td className={`${cell} ${wideOnly}`}>
                {row.kind === "person" ? (
                  <When at={row.user.createdAt} />
                ) : (
                  <span className="text-xs text-ink-muted">
                    Expires <When at={row.invite.expiresAt} />
                  </span>
                )}
              </td>
              <td className={`${cell} w-px py-1 text-right`}>
                <RowActions row={row} onSuspend={onSuspend} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EmailAddress({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  return (
    <>
      {email.slice(0, at)}
      <wbr />
      {email.slice(at)}
    </>
  );
}

function Name({ row }: { row: MemberRow }) {
  if (row.kind === "invite") {
    return (
      <span className="font-medium">
        <EmailAddress email={row.invite.email} />
      </span>
    );
  }
  const { user, lock } = row;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-medium">{user.displayName}</span>
        {lock === "break-glass" ? (
          <span className="whitespace-nowrap rounded border border-line px-1.5 text-[11px] text-ink-muted">
            Break-glass admin
          </span>
        ) : null}
      </div>
      <div className="mt-0.5 text-xs text-ink-muted">@{user.handle}</div>
      <div className="mt-0.5 text-xs text-ink-muted">
        <EmailAddress email={user.email} />
      </div>
      <div className="mt-0.5 text-xs text-ink-muted @xl:hidden">
        {user.totpEnabled ? "Two-factor on" : "Two-factor off"}
      </div>
      {lock === "break-glass" ? (
        <p className="mt-0.5 w-0 min-w-full text-xs text-ink-muted">
          Changes only through{" "}
          <code className="font-mono">
            resolay-server admin transfer-break-glass
          </code>
          .
        </p>
      ) : null}
    </>
  );
}

const shownPeople = [usersQuery.queryKey, actorsQuery.queryKey];

function updateUser(user: User, body: UpdateUser) {
  return api.request(updateUserRoute, { params: { id: user.id }, body });
}

async function save(client: QueryClient, user: User, deactivated: boolean) {
  const updated = await updateUser(user, { deactivated });
  client.setQueryData(usersQuery.queryKey, (users) =>
    users?.map((u) => (u.id === updated.id ? { ...u, ...updated } : u)),
  );
  return updated;
}

function RowActions({ row, onSuspend }: { row: MemberRow } & OnSuspend) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [acting, setActing] = useState<MemberAction | null>(null);
  const answerOnItsWay = useRef(false);
  const actions = actionsOf(row);
  if (actions.length === 0) return null;
  const stayOpenForTheAnswer = (event: Event) => {
    if (answerOnItsWay.current) event.preventDefault();
  };
  const dialog =
    acting === null
      ? null
      : dialogOf(acting, () => setActing(null), answerOnItsWay, onSuspend);
  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <button
            ref={trigger}
            type="button"
            aria-label={`Actions for ${nameOf(row)}`}
            className="grid size-8 place-items-center rounded-md text-base text-ink-muted hover:bg-hover hover:text-ink"
          >
            <span aria-hidden>⋯</span>
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          {actions.map((action) => (
            <MenuItem key={action.kind} onSelect={() => setActing(action)}>
              {actionLabels[action.kind]}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setActing(null);
        }}
      >
        {dialog === null ? null : (
          <DialogContent
            title={dialog.title}
            description={dialog.description}
            onEscapeKeyDown={stayOpenForTheAnswer}
            onInteractOutside={stayOpenForTheAnswer}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              trigger.current?.focus();
            }}
          >
            {acting?.kind === "suspend" && (
              <OpenAssignments user={acting.user} />
            )}
            {dialog.body}
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function dialogOf(
  action: MemberAction,
  onDone: () => void,
  answerOnItsWay: RefObject<boolean>,
  onSuspend: OnSuspend["onSuspend"],
): { title: string; description: string; body: ReactNode } {
  switch (action.kind) {
    case "change-role":
      return {
        title: "Change role",
        description: `Choose the workspace role of ${action.user.displayName}. Owners manage sign-in, OAuth clients and the audit log, and open every team. Admins manage members, agents and the teams they have joined. When an owner becomes an admin, or an admin a member, the app connections they approved for agents end.`,
        body: <ChangeRole user={action.user} onDone={onDone} />,
      };
    case "suspend":
      return {
        title: "Suspend user",
        description: `${action.user.displayName} loses access immediately. Their sessions, personal API keys, and app connections end, including the connections they approved for agents, and tasks delegated to them return to their assignees.`,
        body: (
          <Confirm
            confirm="Suspend"
            stale={shownPeople}
            write={(client) => save(client, action.user, true).then(onSuspend)}
            answerOnItsWay={answerOnItsWay}
            onDone={onDone}
          />
        ),
      };
    case "unsuspend":
      return {
        title: "Unsuspend user",
        description: `${action.user.displayName} can sign in again.`,
        body: (
          <Confirm
            confirm="Unsuspend"
            stale={shownPeople}
            write={(client) => save(client, action.user, false)}
            answerOnItsWay={answerOnItsWay}
            onDone={onDone}
          />
        ),
      };
    case "reset-two-factor":
      return {
        title: "Reset two-factor authentication",
        description: `The second-factor requirement and recovery codes for ${action.user.displayName} will be removed.`,
        body: (
          <Confirm
            confirm="Reset"
            stale={[usersQuery.queryKey]}
            write={async (queryClient) => {
              await api.request(resetUserTotpRoute, {
                params: { id: action.user.id },
              });
              queryClient.setQueryData(usersQuery.queryKey, (users) =>
                users?.map((user) => withoutTwoFactor(user, action.user.id)),
              );
            }}
            answerOnItsWay={answerOnItsWay}
            onDone={onDone}
          />
        ),
      };
    case "revoke":
      return {
        title: "Revoke invite",
        description: `The invite link for ${action.invite.email} stops working.`,
        body: (
          <Confirm
            confirm="Revoke"
            stale={[invitesQuery.queryKey]}
            write={() =>
              api.request(deleteInviteRoute, {
                params: { id: action.invite.id },
              })
            }
            answerOnItsWay={answerOnItsWay}
            onDone={onDone}
          />
        ),
      };
  }
}

function leftRunningQuery(user: User) {
  return queryOptions({
    queryKey: ["admin", "users", user.id, "left-running"],
    queryFn: async ({ client }) => {
      const [teams, webhooks] = await Promise.all([
        client.fetchQuery(projectsQuery),
        client.fetchQuery(webhooksQuery),
      ]);
      const perTeam = await Promise.all(
        teams.map(async ({ id, key, name, visibility }) => {
          if (visibility !== "private") return [];
          const members = await client.fetchQuery(membersQuery(key));
          if (members.some(({ actor }) => actor.id === user.id)) return [];
          const channels = await client.fetchQuery(
            projectChatIntegrationsQuery(key),
          );
          return [
            ...webhooks
              .filter((row) => row.teamId === id && row.ownerId === user.id)
              .map((row) => ({ ...row, kind: "webhook" })),
            ...channels
              .filter(({ createdById }) => createdById === user.id)
              .map((row) => ({ ...row, kind: "chat channel" })),
          ].map((row) => ({
            id: row.id,
            text: `${name}: ${row.kind} ${row.url}, ${webhookStatusOf(row.disabledReason).label}`,
          }));
        }),
      );
      return perTeam.flat();
    },
  });
}

function LeftRunning({
  user,
  read,
}: {
  user: User;
  read: UseQueryResult<{ id: string; text: string }[]>;
}) {
  if (read.isFetching)
    return (
      <p role="status" className="text-[13px] text-ink-muted">
        Checking what {user.displayName} set up in private teams…
      </p>
    );
  if (read.error)
    return (
      <div className="grid justify-items-start gap-2">
        <ErrorAlert error={read.error} />
        <Button onClick={() => void read.refetch()}>Try again</Button>
      </div>
    );
  if (!read.data?.length) return null;
  return (
    <div className="grid gap-1 text-[13px]">
      <p>
        {user.displayName} set these up in private teams they have not joined.
        They stay as they are, and another owner can delete them or change their
        URL.
      </p>
      <ul className="list-disc pl-5">
        {read.data.map(({ id, text }) => (
          <li key={id} className="wrap-anywhere">
            {text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChangeRole({ user, onDone }: { user: User; onDone: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [role, setRole] = useState(user.workspaceRole);
  const demotesOwner = user.workspaceRole === "owner" && role !== "owner";
  const leftRunning = useQuery({
    ...leftRunningQuery(user),
    enabled: demotesOwner,
  });
  const update = useInvalidatingWrite(
    shownPeople,
    (workspaceRole: WorkspaceRoleWithOwner) =>
      updateUser(user, { workspaceRole }),
  );
  const errors = fieldErrors(update.error);
  const choices =
    me.workspaceRole === "owner"
      ? [...roleOptions, { value: "owner" as const, label: roleLabels.owner }]
      : roleOptions;
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        update.mutate(role, { onSuccess: onDone });
      }}
    >
      <ChoiceField
        label="Role"
        choices={choices}
        value={role}
        onChange={setRole}
        error={errors.get("/workspaceRole")}
      />
      {demotesOwner ? <LeftRunning user={user} read={leftRunning} /> : null}
      {errors.size === 0 ? <ErrorAlert error={update.error} /> : null}
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button
          type="submit"
          variant="primary"
          disabled={
            update.isPending ||
            (demotesOwner && (!leftRunning.isSuccess || leftRunning.isFetching))
          }
        >
          Save
        </Button>
      </div>
    </form>
  );
}

function Confirm({
  confirm,
  stale,
  write,
  answerOnItsWay,
  onDone,
}: {
  confirm: string;
  stale: readonly QueryKey[];
  write: (queryClient: QueryClient) => Promise<unknown>;
  answerOnItsWay: RefObject<boolean>;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const mutation = useInvalidatingWrite(stale, async () => {
    try {
      return await write(queryClient);
    } finally {
      answerOnItsWay.current = false;
    }
  });
  return (
    <div className="grid gap-4">
      <ErrorAlert error={mutation.error} />
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="ghost" disabled={mutation.isPending}>
            Cancel
          </Button>
        </DialogClose>
        <Button
          variant="primary"
          disabled={mutation.isPending}
          onClick={() => {
            if (answerOnItsWay.current) return;
            answerOnItsWay.current = true;
            mutation.mutate(undefined, { onSuccess: onDone });
          }}
        >
          {confirm}
        </Button>
      </div>
    </div>
  );
}

function InviteDialog() {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary" className="ml-auto">
          Invite
        </Button>
      </DialogTrigger>
      {open ? (
        <DialogContent
          title="Invite"
          description="Resolay makes an invite link for you to share. It works for 7 days."
        >
          <InviteForm onDone={() => setOpen(false)} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function InviteForm({ onDone }: { onDone: () => void }) {
  const { data: workspace } = useSuspenseQuery(workspaceQuery);
  const [role, setRole] = useState<WorkspaceRole>("member");
  const create = useInvalidatingWrite(
    [invitesQuery.queryKey],
    (body: { email: string; role: WorkspaceRole }) =>
      api.request(createInviteRoute, { body }),
  );
  if (create.data !== undefined) {
    return <InviteLink url={create.data.url} onDone={onDone} />;
  }
  const errors = fieldErrors(create.error);
  const emailError = isProblem(create.error, "email-taken")
    ? "A person with this email is already a member."
    : errors.get("/email");
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const email = textOf(new FormData(event.currentTarget), "email");
        create.mutate({ email, role });
      }}
    >
      <TextField
        label="Email"
        name="email"
        type="email"
        required
        autoComplete="off"
        spellCheck={false}
        error={emailError}
      />
      <div className="grid gap-1.5">
        <ChoiceField
          label="Invite as"
          choices={roleOptions}
          value={role}
          onChange={setRole}
          error={errors.get("/role")}
        />
        {workspace.passwordSignIn ? null : (
          <p className="text-xs text-ink-muted">
            Password sign-in is off, so they sign in through single sign-on.
          </p>
        )}
      </div>
      {errors.size === 0 && emailError === undefined ? (
        <ErrorAlert error={create.error} />
      ) : null}
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Create invite
        </Button>
      </div>
    </form>
  );
}

function InviteLink({ url, onDone }: { url: string; onDone: () => void }) {
  return (
    <div className="grid gap-4">
      <ShownOnce label="Invite link" value={url} />
      <div className="flex justify-end">
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}
