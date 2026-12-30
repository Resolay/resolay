import type { Project } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { managesProject, meQuery, removeMember } from "../api.ts";
import { focusTeam } from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";

type Props = {
  team: Project;
  showPages?: boolean;
  sidebar?: { className: string; current: boolean };
};

export function LeaveTeam({ team, showPages, sidebar }: Props) {
  const { data: me } = useSuspenseQuery(meQuery);
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const left = useRef(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const staysVisible =
    team.visibility === "public" || me.workspaceRole === "owner";
  const leave = useMutation({
    mutationFn: () => removeMember(team.key, me.id),
    onSuccess: async () => {
      if (!staysVisible) await navigate({ to: "/teams" });
      queryClient.removeQueries({ type: "inactive" });
      await queryClient.invalidateQueries();
    },
  });
  const submit = () =>
    leave.mutateAsync().then(
      () => {
        left.current = true;
        setConfirming(false);
        focusTeam(team.key);
      },
      () => {},
    );
  const consequence = staysVisible
    ? "You can still read and work on its tasks, and join again."
    : me.role === "admin"
      ? "You will no longer see its tasks, but you can join again."
      : "You will no longer see this team or its tasks, and you cannot come back unless someone adds you.";
  const base = `/teams/${team.key}`;
  const settings = managesProject(team, me) && {
    "Team settings": `${base}/settings/general`,
  };
  const pages = sidebar
    ? { ...settings, Members: `${base}/members`, Views: `${base}/views` }
    : {
        Members: `${base}/members`,
        ...settings,
        Projects: `/projects?team=${team.key}`,
      };
  const scope = sidebar ? "" : showPages ? " page" : " membership";
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        if (leave.isPending) return;
        setConfirming(open);
        if (!open) leave.reset();
      }}
    >
      <Menu>
        <MenuTrigger asChild>
          <button
            ref={trigger}
            type="button"
            className={
              sidebar?.className ??
              `min-h-7 w-6 rounded-md text-ink-muted hover:bg-hover hover:text-ink ${team.myRole === null ? "md:hidden" : ""}`
            }
            aria-label={`${team.name}${scope} actions`}
            aria-current={sidebar?.current ? "page" : undefined}
          >
            ⋯
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          {(showPages || sidebar) &&
            Object.entries(pages).map(([name, to]) => (
              <MenuItem
                asChild
                key={name}
                className={sidebar ? "" : "md:hidden"}
              >
                <Link
                  to={to}
                  state={
                    name === "Team settings" ? { settingsEntry: true } : {}
                  }
                >
                  {name}
                </Link>
              </MenuItem>
            ))}
          {team.myRole !== null && (
            <MenuItem onSelect={() => setConfirming(true)}>
              Leave team…
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      {confirming ? (
        <DialogContent
          title={`Leave ${team.name}?`}
          description={`${consequence} Tasks delegated to you here return to their assignees, and tasks assigned to you stay assigned.`}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (left.current) focusTeam(team.key, trigger.current);
            else trigger.current?.focus();
          }}
        >
          {isProblem(leave.error, "not-found") ? (
            <FormAlert>
              You are no longer a member of this team. Reload the page to see
              your teams.
            </FormAlert>
          ) : (
            <ErrorAlert error={leave.error} />
          )}
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="ghost" disabled={leave.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              variant="primary"
              disabled={leave.isPending}
              onClick={() => void submit()}
            >
              Leave team
            </Button>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
