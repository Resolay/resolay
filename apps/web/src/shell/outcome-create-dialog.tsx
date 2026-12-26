import {
  type ActorId,
  createOutcomeRoute,
  type OutcomeState,
  type ProjectId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueries,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, captureSession, membersQuery, projectsQuery } from "../api.ts";
import { errorAt, fieldErrors } from "../forms.ts";
import { showCreatedOutcome } from "../outcome-create-cache.ts";
import { stateLabels } from "../screens/outcomes.tsx";
import { Button } from "../ui/button.tsx";
import { DialogContent } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { useWorkspaceMentionSource } from "../ui/markdown.tsx";
import { TextField } from "../ui/text-field.tsx";

export function OutcomeCreateDialog({
  onClose,
  onCloseAutoFocus,
  initialTeamId,
}: {
  initialTeamId?: ProjectId | undefined;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const mentions = useWorkspaceMentionSource();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [leadTeamId, setLeadTeamId] = useState<ProjectId | undefined>(
    teams.find((team) => team.id === initialTeamId)?.id ?? teams[0]?.id,
  );
  const [otherTeams, setOtherTeams] = useState<ProjectId[]>([]);
  const [leadId, setLeadId] = useState<ActorId | null>(null);
  const [state, setState] = useState<OutcomeState>("backlog");
  const [startOn, setStartOn] = useState("");
  const [targetOn, setTargetOn] = useState("");
  const [description, setDescription] = useState("");
  const chosen = teams.filter(
    (team) => team.id === leadTeamId || otherTeams.includes(team.id),
  );
  const members = useQueries({
    queries: chosen.map((team) => membersQuery(team.key)),
  });
  const actors = [
    ...new Map(
      members
        .flatMap((result) => result.data ?? [])
        .filter(({ actor }) => !actor.deactivatedAt)
        .map(({ actor }) => [actor.id, actor]),
    ).values(),
  ];
  const create = useMutation({
    mutationFn: async () => {
      if (leadTeamId === undefined) throw new Error("Choose a lead team.");
      const session = captureSession(queryClient);
      const outcome = await api.request(createOutcomeRoute, {
        body: {
          name,
          leadTeamId,
          teamIds: chosen.map((team) => team.id),
          leadId,
          state,
          startOn: startOn || null,
          targetOn: targetOn || null,
          description,
        },
      });
      return { outcome, session };
    },
    onSuccess: async ({ outcome, session }) => {
      await showCreatedOutcome(queryClient, outcome, session, () => {
        onClose();
        void navigate({ to: "/project/$id", params: { id: outcome.id } });
      });
    },
  });
  const errors = fieldErrors(create.error);
  return (
    <DialogContent
      title="Create project"
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={(event) => {
        if (create.isPending) event.preventDefault();
      }}
      onInteractOutside={(event) => {
        if (create.isPending) event.preventDefault();
      }}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <fieldset
          disabled={create.isPending}
          inert={create.isPending}
          className="grid gap-4"
        >
          <TextField
            label="Name"
            error={errorAt(errors, "/name")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={255}
            autoFocus
          />
          <SelectField
            label="Lead team"
            error={errorAt(errors, "/leadTeamId")}
            value={leadTeamId ?? ""}
            onChange={(event) => {
              const id = event.target.value as ProjectId;
              setLeadTeamId(id);
              setOtherTeams((current) => current.filter((item) => item !== id));
              setLeadId(null);
            }}
            required
          >
            {teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name} ({team.key})
              </option>
            ))}
          </SelectField>
          <fieldset className="grid gap-1">
            <legend className="text-[13px] font-medium">Other teams</legend>
            {teams
              .filter((team) => team.id !== leadTeamId)
              .map((team) => (
                <label key={team.id} className="flex gap-2">
                  <input
                    type="checkbox"
                    checked={otherTeams.includes(team.id)}
                    onChange={(event) => {
                      setOtherTeams((current) =>
                        event.target.checked
                          ? [...current, team.id]
                          : current.filter((id) => id !== team.id),
                      );
                      setLeadId(null);
                    }}
                  />
                  {team.name} ({team.key})
                </label>
              ))}
            {errorAt(errors, "/teamIds") ? (
              <p className="text-xs text-danger">
                {errorAt(errors, "/teamIds")}
              </p>
            ) : null}
          </fieldset>
          <SelectField
            label="Lead"
            error={
              errorAt(errors, "/leadId") ??
              (isProblem(create.error, "actor-not-member")
                ? create.error.message
                : undefined)
            }
            value={leadId ?? ""}
            onChange={(event) =>
              setLeadId(
                event.target.value ? (event.target.value as ActorId) : null,
              )
            }
          >
            <option value="">No lead</option>
            {actors.map((actor) => (
              <option key={actor.id} value={actor.id}>
                {actor.displayName}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="State"
            error={errorAt(errors, "/state")}
            value={state}
            onChange={(event) => setState(event.target.value as OutcomeState)}
          >
            {Object.entries(stateLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Start date"
            error={errorAt(errors, "/startOn")}
            type="date"
            value={startOn}
            onChange={(event) => setStartOn(event.target.value)}
          />
          <TextField
            label="Target date"
            error={errorAt(errors, "/targetOn")}
            type="date"
            value={targetOn}
            onChange={(event) => setTargetOn(event.target.value)}
          />
          <MarkdownField
            label="Description"
            error={errorAt(errors, "/description")}
            defaultValue=""
            mentions={mentions}
            onChange={setDescription}
          />
          <ErrorAlert error={create.error} />
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              type="submit"
              disabled={!leadTeamId || !name.trim()}
            >
              Create project
            </Button>
          </div>
        </fieldset>
      </form>
    </DialogContent>
  );
}
