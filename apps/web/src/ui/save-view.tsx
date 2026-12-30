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
import { type Display, viewDisplay } from "../display-options.ts";
import { problemMessage } from "../problem-message.ts";
import { viewFilterOf } from "../saved-view.ts";
import type { TeamView } from "../screens/team.tsx";
import { focusPageHeading, usePageCommands } from "../shell/command-host.tsx";
import { insideKeyOwner } from "../shell-keys.ts";
import { filterKeys, type TaskFilters } from "../task-filters.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogClose, DialogContent } from "./dialog.tsx";
import { SelectField } from "./fields.tsx";
import { FormAlert } from "./form-alert.tsx";
import { focusFilterButton, useFilterWords } from "./task-filters.tsx";
import { TextField } from "./text-field.tsx";

type Named = { name: string; shared: boolean };

type ViewFormProps = Omit<Parameters<typeof DialogContent>[0], "children"> & {
  children?: Parameters<typeof DialogContent>[0]["children"];
  action: string;
  name?: string;
  canShare?: boolean;
  sidebar?: boolean;
  alert: string | null;
  blocked?: boolean;
  saving: boolean;
  onSubmit: (
    named: Named,
    nameChanged: () => boolean,
    sidebar: boolean,
  ) => void;
};

export function ViewForm(p: ViewFormProps) {
  const { action, name, canShare, alert, onSubmit, sidebar, ...rest } = p;
  const { blocked, saving, children, ...dialog } = rest;
  return (
    <DialogContent {...dialog}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (saving || blocked) return;
          const entered = new FormData(event.currentTarget);
          const name = String(entered.get("name")).trim();
          const form = event.currentTarget;
          const stays = form.closest<HTMLElement>('[role="dialog"]');
          const input = form.querySelector("input");
          (input ?? stays)?.focus();
          const named = { name, shared: entered.get("shared") === "true" };
          onSubmit(
            named,
            () => input !== null && input.value.trim() !== name,
            entered.has("sidebar"),
          );
        }}
      >
        {name !== undefined && (
          <TextField
            label="Name"
            name="name"
            defaultValue={name}
            maxLength={80}
            pattern=".*\S.*"
            readOnly={saving && name === ""}
            required
          />
        )}
        {canShare && (
          <SelectField label="Who can see it" name="shared" disabled={saving}>
            <option value="false">Only me</option>
            <option value="true">Everyone who can open this team</option>
          </SelectField>
        )}
        {sidebar && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="sidebar" defaultChecked />
            Show in my sidebar
          </label>
        )}
        {alert && <FormAlert>{alert}</FormAlert>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost" disabled={saving}>
              Cancel
            </Button>
          </DialogClose>
          {children}
          <Button variant="primary" type="submit" disabled={blocked || saving}>
            {saving ? "Saving…" : action}
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

type Shown = TeamView & { filters: TaskFilters; display: Display };

export const goneText = (gone: string[]) =>
  `Part of this filter no longer exists. Remove it first: ${gone.join(", ")}.`;

type SaveDialogProps = {
  label?: string;
  ref?: React.Ref<HTMLButtonElement>;
  sidebar?: boolean;
  canShare?: boolean;
  blocked?: string | undefined;
  create: (
    named: Named,
    key: string,
    sidebar: boolean,
  ) => Promise<{ id: string }>;
  openSaved: (id: string) => Promise<unknown>;
  onSettled?: (error: Error | null) => Promise<unknown>;
};

export function SaveView(
  p: (Shown & Pick<SaveDialogProps, "label" | "ref">) | SaveDialogProps,
) {
  return "create" in p ? <SaveDialog {...p} /> : <TeamSaveView {...p} />;
}

function TeamSaveView(p: Shown & Pick<SaveDialogProps, "label" | "ref">) {
  const { project, viewType, filters, display } = p;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const gone = useFilterWords(
    project.key,
    statuses,
    !!filters.project.length,
  ).goneIn(filters);
  const blocked = filterKeys.some((key) => filters[key].length > 100)
    ? "A condition holds at most 100 values."
    : gone.length
      ? goneText(gone)
      : undefined;
  return (
    <SaveDialog
      {...p}
      blocked={blocked}
      canShare={project.myRole !== null || me.workspaceRole === "owner"}
      create={async (named, key) => {
        const saved = await api.request(createViewRoute, {
          headers: { "idempotency-key": key },
          body: {
            ...named,
            teamId: project.id,
            viewType,
            filter: viewFilterOf(filters),
            display: viewDisplay(viewType, display) as CreateView["display"],
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        });
        queryClient.setQueryData(viewQuery(saved.id).queryKey, saved);
        return saved;
      }}
      openSaved={(id) =>
        navigate({
          to: "/teams/$key/views/{-$id}",
          params: { key: project.key, id },
        })
      }
      onSettled={(error) =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: ["views"] }),
          isProblem(error, "validation") &&
            queryClient.invalidateQueries({
              queryKey: ["projects", project.key],
            }),
        ])
      }
    />
  );
}

function SaveDialog({ label = "Save view", ...p }: SaveDialogProps) {
  const [isOpen, setOpen] = useState(false);
  const [key, setKey] = useState(idempotencyKey);
  const opener = useRef<Element>(null);
  const save = useMutation({
    mutationFn: ({ named, sidebar }: { named: Named; sidebar: boolean }) =>
      p.create(named, key, sidebar),
    onSettled: (_, error) => p.onSettled?.(error),
  });
  const { error, isPending } = save;
  const reused = isProblem(error, "idempotency-key-reused");
  const open = (from: Element | null = document.activeElement) => {
    opener.current = from;
    if (save.isSuccess || reused || isProblem(error, "not-found"))
      setKey(idempotencyKey());
    save.reset();
    setOpen(true);
  };
  const openSaved = async ({ id }: { id: string }) => {
    setOpen(false);
    await p.openSaved(id);
    requestAnimationFrame(focusPageHeading);
  };
  usePageCommands("View", () => [
    { id: "save-view", label, shortcut: "Alt+V", run: open },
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
    const kept = "main *, [role=dialog] *";
    if (from instanceof HTMLElement && from.matches(kept)) from.focus();
    else focusFilterButton();
  };
  return (
    <Dialog open={isOpen} onOpenChange={() => isPending || setOpen(false)}>
      <Button
        variant="ghost"
        className="h-7 px-2 text-xs"
        ref={p.ref}
        aria-keyshortcuts="Alt+V"
        title={`${label} (Alt+V)`}
        onClick={() => open()}
      >
        {label}
      </Button>
      <ViewForm
        title={label}
        action={label}
        name=""
        {...(p.canShare && { canShare: true })}
        {...(p.sidebar && { sidebar: true })}
        alert={
          p.blocked ??
          (reused
            ? "This view was saved the first time. You find it under Views."
            : error && problemMessage(error))
        }
        blocked={!!p.blocked}
        saving={isPending}
        onSubmit={(named, _, sidebar) =>
          save.mutate({ named, sidebar }, { onSuccess: openSaved })
        }
        onCloseAutoFocus={back}
      />
    </Dialog>
  );
}
