import {
  type CreateProject,
  createProjectRoute,
  ProjectKey,
  ProjectName,
  suggestTeamKey,
  type TeamVisibility,
  teamDescriptionLimit,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { api, meQuery, workspaceQuery } from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import { DialogContent } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { VisibilityChoices } from "../ui/team-visibility.tsx";
import { TextField } from "../ui/text-field.tsx";
import { showCreatedTeam, teamCreateSession } from "./team-create-cache.ts";

const keyRule = ProjectKey.safeParse("").error?.issues[0]?.message ?? "";

export function TeamCreateDialog({
  onCreated,
  onCancel,
  onCloseAutoFocus,
}: {
  onCreated: (key: ProjectKey) => void;
  onCancel: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [visibility, setVisibility] = useState<TeamVisibility>("public");
  const [keyEdited, setKeyEdited] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const create = useMutation({
    mutationFn: ({
      body,
    }: {
      body: Omit<CreateProject, "agentGuidance">;
      sessionIsCurrent: () => boolean;
    }) => api.request(createProjectRoute, { body }),
    onSuccess: (team, { sessionIsCurrent }) => {
      showCreatedTeam(queryClient, team, sessionIsCurrent, () =>
        onCreated(team.key),
      );
    },
    onError: (error) => {
      const errors = fieldErrors(error);
      if (isProblem(error, "project-key-taken") || errorAt(errors, "/key"))
        keyRef.current?.focus();
      else if (errorAt(errors, "/name")) nameRef.current?.focus();
      if (isProblem(error, "team-creation-restricted")) {
        for (const { queryKey } of [meQuery, workspaceQuery]) {
          void queryClient.invalidateQueries({ queryKey, exact: true });
        }
      }
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  const errors = fieldErrors(create.error);
  const taken = isProblem(create.error, "project-key-taken");
  const nameError =
    errorAt(errors, "/name") ??
    (submitted && !ProjectName.safeParse(name).success
      ? "Enter a name of up to 100 characters."
      : undefined);
  const keyError = taken
    ? "Another team uses this key or used it before."
    : (errorAt(errors, "/key") ??
      ((key !== "" || submitted) && !ProjectKey.safeParse(key).success
        ? keyRule
        : undefined));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    setSubmitted(true);
    const parsedName = ProjectName.safeParse(name);
    const parsedKey = ProjectKey.safeParse(key);
    if (!parsedName.success) {
      nameRef.current?.focus();
      return;
    }
    if (!parsedKey.success) {
      keyRef.current?.focus();
      return;
    }
    submitting.current = true;
    create.mutate({
      body: {
        name: parsedName.data,
        key: parsedKey.data,
        description: textOf(new FormData(event.currentTarget), "description"),
        visibility,
      },
      sessionIsCurrent: teamCreateSession(queryClient),
    });
  }
  return (
    <DialogContent
      title="Create team"
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={(event) => {
        if (submitting.current) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (submitting.current) event.preventDefault();
      }}
    >
      <form className="grid gap-4" noValidate onSubmit={submit}>
        <TextField
          ref={nameRef}
          label="Name"
          autoFocus
          autoComplete="off"
          maxLength={100}
          value={name}
          readOnly={create.isPending}
          error={nameError}
          onChange={(event) => {
            if (submitting.current) return;
            const value = event.target.value;
            setName(value);
            if (!keyEdited) setKey(suggestTeamKey(value) ?? "");
            create.reset();
          }}
        />
        <TextField
          ref={keyRef}
          label="Key"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={10}
          value={key}
          readOnly={create.isPending}
          hint={keyRule}
          error={keyError}
          onChange={(event) => {
            if (submitting.current) return;
            setKeyEdited(true);
            setKey(event.target.value);
            create.reset();
          }}
        />
        <TextField
          label="Description (optional)"
          name="description"
          maxLength={teamDescriptionLimit}
          readOnly={create.isPending}
          error={errorAt(errors, "/description")}
          onChange={() => create.reset()}
        />
        <VisibilityChoices
          value={visibility}
          onChange={setVisibility}
          disabled={create.isPending}
        />
        <ErrorAlert
          error={
            taken ||
            errorAt(errors, "/name") ||
            errorAt(errors, "/key") ||
            errorAt(errors, "/description")
              ? null
              : create.error
          }
        />
        <div className="flex justify-end gap-2">
          <Button
            onClick={() => {
              if (!submitting.current) onCancel();
            }}
            disabled={create.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            Create team
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}
