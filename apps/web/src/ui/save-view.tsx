import { type CreateView, createViewRoute } from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { api, meQuery, statusesQuery, viewQuery } from "../api.ts";
import { type Display, savable } from "../display-options.ts";
import { problemMessage } from "../problem-message.ts";
import { viewFilterOf } from "../saved-view.ts";
import type { TeamView } from "../screens/team.tsx";
import { focusPageHeading, usePageCommands } from "../shell/command-host.tsx";
import { insideKeyOwner } from "../shell-keys.ts";
import type { TaskFilters } from "../task-filters.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogClose, DialogContent } from "./dialog.tsx";
import { SelectField } from "./fields.tsx";
import { FormAlert } from "./form-alert.tsx";
import { focusFilterButton, useFilterWords } from "./task-filters.tsx";
import { TextField } from "./text-field.tsx";

type Named = { name: string; shared: boolean };

type ViewFormProps = Omit<Parameters<typeof DialogContent>[0], "children"> & {
  action: string;
  name?: string;
  canShare?: boolean;
  alert: string | null;
  blocked?: boolean;
  onSubmit: (named: Named) => void;
};

export function ViewForm(p: ViewFormProps) {
  const { action, name, canShare, alert, blocked, onSubmit, ...dialog } = p;
  return (
    <DialogContent {...dialog}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const entered = new FormData(event.currentTarget);
          const name = String(entered.get("name")).trim();
          onSubmit({ name, shared: entered.get("shared") === "true" });
        }}
      >
        {name !== undefined && (
          <TextField
            label="Name"
            name="name"
            defaultValue={name}
            maxLength={80}
            pattern=".*\S.*"
            required
          />
        )}
        {canShare && (
          <SelectField label="Who can see it" name="shared">
            <option value="false">Only me</option>
            <option value="true">Everyone who can open this team</option>
          </SelectField>
        )}
        {alert && <FormAlert>{alert}</FormAlert>}
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost">Cancel</Button>
          </DialogClose>
          <Button variant="primary" type="submit" disabled={blocked}>
            {action}
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

type Shown = TeamView & { filters: TaskFilters; display: Display };

export function SaveView({ project, viewType, filters, display }: Shown) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const gone = useFilterWords(project.key, statuses).goneIn(filters);
  const [openKey, setOpenKey] = useState("");
  const opener = useRef<Element>(null);
  const save = useMutation({
    mutationFn: (named: Named) =>
      api.request(createViewRoute, {
        headers: { "idempotency-key": openKey },
        body: {
          ...named,
          teamId: project.id,
          viewType,
          filter: viewFilterOf(filters),
          display: savable(viewType, display) as CreateView["display"],
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      }),
    onSuccess: async (view) => {
      queryClient.setQueryData(viewQuery(view.id).queryKey, view);
      setOpenKey("");
      const params = { key: project.key, id: view.id };
      await navigate({ to: "/teams/$key/views/{-$id}", params });
      requestAnimationFrame(focusPageHeading);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["views"] }),
  });
  const { error, isPending } = save;
  const open = () => {
    opener.current = document.activeElement;
    save.reset();
    setOpenKey(idempotencyKey());
  };
  usePageCommands("View", () => [
    { id: "save-view", label: "Save view", shortcut: "Alt+V", run: open },
  ]);
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const { altKey, code, ctrlKey, metaKey, shiftKey } = event;
    if (!altKey || code !== "KeyV" || ctrlKey || metaKey || shiftKey) return;
    if (event.repeat || insideKeyOwner(event.target)) return;
    event.preventDefault();
    open();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  const back = () => {
    const from = opener.current;
    if (from instanceof HTMLElement && from.matches("main *")) from.focus();
    else focusFilterButton();
  };
  return (
    <Dialog open={!!openKey} onOpenChange={() => isPending || setOpenKey("")}>
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        aria-keyshortcuts="Alt+V"
        title="Save view (Alt+V)"
        onClick={open}
      >
        Save view
      </Button>
      {openKey && (
        <ViewForm
          title="Save view"
          action="Save view"
          name=""
          canShare={project.myRole !== null || me.workspaceRole === "owner"}
          alert={
            gone.length > 0
              ? `Part of this filter no longer exists. Remove it first: ${gone.join(", ")}.`
              : isProblem(error, "idempotency-key-reused")
                ? "This view was saved the first time. You find it under Views."
                : error && problemMessage(error)
          }
          blocked={gone.length > 0}
          onSubmit={(named) => !isPending && save.mutate(named)}
          onCloseAutoFocus={back}
        />
      )}
    </Dialog>
  );
}
