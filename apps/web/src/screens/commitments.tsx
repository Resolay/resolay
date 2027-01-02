import {
  type ActorId,
  type Commitment,
  type CommitmentId,
  createCommitmentRoute,
  listCommitmentsRoute,
  meRoute,
  type Outcome,
  type OutcomeId,
  settleCommitmentRoute,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { type MouseEvent, useState } from "react";
import {
  api,
  captureSession,
  invalidateOutcomeProgress,
  meQuery,
  networkFailures,
  unconfirmed,
} from "../api.ts";
import { connectivity } from "../connectivity.ts";
import {
  keepPlanDraft,
  keptPlanDraft,
  nullWhenSuspended,
  readAll,
} from "../initiatives.ts";
import { useCommandHost } from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { MarkdownField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown, useWorkspaceMentionSource } from "../ui/markdown.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { refusal } from "./initiative-create.tsx";

const commitmentsQuery = (person: ActorId, id: OutcomeId) =>
  queryOptions({
    queryKey: ["commitments", person, id],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: ({ signal }) =>
      readAll((cursor) =>
        api.request(listCommitmentsRoute, {
          params: { id },
          query: { limit: 200, cursor },
          signal,
        }),
      ).catch(nullWhenSuspended),
  });

type Draft = {
  text: string;
  tag: string;
  key: string | undefined;
  unclear: boolean;
};
type Shown = { rows: Commitment[]; etag: string };
type Opened = { id?: CommitmentId | undefined; opener: HTMLElement };

const headingId = "project-commitments";
const none =
  "No open commitments. A commitment is what this project itself promises, in its own words.";

function Texts({ commitment }: { commitment: Commitment }) {
  return (
    <div className="min-w-0">
      <Markdown source={commitment.text} />
      {commitment.settlement !== null && (
        <>
          <p className="mt-2 font-medium">How it was settled</p>
          <Markdown source={commitment.settlement} />
        </>
      )}
    </div>
  );
}

function CommitmentDialog({
  outcome,
  editable,
  list,
  form: { id, opener },
  onClose,
}: {
  outcome: Outcome;
  editable: boolean;
  list: Shown;
  form: Opened;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const mentions = useWorkspaceMentionSource();
  const { announce } = useCommandHost();
  const { data: me } = useSuspenseQuery(meQuery);
  const slot = id ? (`${outcome.id}/${id}` as const) : outcome.id;
  const target = list.rows.find((row) => row.id === id);
  const tagIn = (shown: Shown) =>
    (shown.rows.find((row) => row.id === id) ?? shown).etag;
  const [draft, setDraft] = useState<Draft>(
    () =>
      keptPlanDraft<Draft>(me.id, "commitment", slot) ?? {
        text: "",
        tag: tagIn(list),
        key: undefined,
        unclear: false,
      },
  );
  const keep = (next: Draft) => {
    keepPlanDraft(me.id, "commitment", slot, next);
    setDraft(next);
  };
  const unclear = draft.unclear || draft.key !== undefined;
  const query = commitmentsQuery(me.id, outcome.id);
  const save = useMutation({
    mutationFn: async ({ text, tag, key }: Draft & { key: string }) => {
      if (connectivity.current() === "offline")
        await api.request(meRoute).catch(() => undefined);
      const headers = { "idempotency-key": key, "if-match": tag };
      return id
        ? api.request(settleCommitmentRoute, {
            params: { id: outcome.id, commitmentId: id },
            headers,
            body: { settlement: text },
          })
        : api.request(createCommitmentRoute, {
            params: { id: outcome.id },
            headers,
            body: { text },
          });
    },
    onMutate: () => captureSession(client),
    onSuccess: async (_, __, session) => {
      if (!session?.isCurrent()) return;
      keepPlanDraft(me.id, "commitment", slot);
      await client.invalidateQueries(query);
    },
    onError: async (error, sent, session) => {
      if (
        !session?.isCurrent() ||
        unconfirmed(error) ||
        isProblem(error, "unauthenticated")
      )
        return;
      if (isProblem(error, "outcome-archived"))
        invalidateOutcomeProgress(client, session, outcome.id);
      const latest = isProblem(error, "precondition-failed")
        ? await client.fetchQuery(query).catch(() => null)
        : undefined;
      if (latest === null || !session.isCurrent()) return;
      keep({ ...sent, key: undefined, tag: latest ? tagIn(latest) : sent.tag });
    },
  });
  const settled = typeof target?.settlement === "string";
  const stopped = !draft.key && (!editable || settled);
  const moved = !id && isProblem(save.error, "precondition-failed");
  const warns = !id && draft.unclear && (save.isIdle || moved);
  const whyRefused = () => {
    const archived = `The project is archived${unclear ? "" : ", so nothing was saved"}.`;
    const refused =
      refusal(save.error, "project", unclear) ??
      (editable || draft.key ? undefined : archived);
    if (!refused || isProblem(save.error, "not-found")) return refused;
    return `${refused} ${warns ? "Your earlier save may be in this list. " : ""}Your draft is kept.`;
  };
  const whyUnsaved = () => {
    if (warns)
      return "Your earlier save may be in this list. Your draft is kept. Save again only if it is not.";
    if (moved)
      return "The commitments of this project changed, so yours was not saved. Your draft is kept. Look at the current ones, then save again.";
    const lost = draft.key || (save.error && unconfirmed(save.error));
    if (!lost || isProblem(save.error, "planning-suspended")) return undefined;
    return `It’s unclear whether your ${id ? "settlement" : "commitment"} was saved. Your draft is kept, and saving it again unchanged does not ${id ? "apply" : "create"} it twice.`;
  };
  const explain = () => {
    if (save.isPending) return undefined;
    if (settled && !draft.key)
      return unclear
        ? "This commitment is settled, maybe by your earlier save. Your draft is kept."
        : "This commitment was settled meanwhile, so your text was not saved. Your draft is kept.";
    return whyRefused() ?? whyUnsaved();
  };
  const explanation = explain();
  const submit = () => {
    if (stopped || !draft.text.trim()) return;
    const ready = { ...draft, key: draft.key ?? idempotencyKey(), unclear };
    keep(ready);
    save.mutate(ready, {
      onSuccess: () => {
        announce(id ? "Commitment settled." : "Commitment written.", true);
        onClose();
      },
    });
  };
  const dismiss = (event?: Event) => {
    event?.preventDefault();
    if (save.isPending) return;
    const what = id ? "your settlement" : "this commitment";
    if ((draft.text || unclear) && !window.confirm(`Discard ${what}?`)) return;
    keepPlanDraft(me.id, "commitment", slot);
    onClose();
  };
  const action = id ? "Settle commitment" : "Write commitment";
  return (
    <Dialog open>
      <DialogContent
        title={action}
        description={`Everyone who can open this project, now or later, reads this text. ${id ? "Neither the commitment nor its settlement can be edited or deleted." : "A commitment can be settled, but never edited or deleted."}`}
        onEscapeKeyDown={dismiss}
        onInteractOutside={dismiss}
        onCloseAutoFocus={(event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          const heading = document.getElementById(headingId);
          (opener.isConnected ? opener : heading)?.focus();
        }}
      >
        {target && <Texts commitment={target} />}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <fieldset
            disabled={save.isPending}
            inert={save.isPending}
            className="grid min-w-0 gap-4"
          >
            <MarkdownField
              label={id ? "How it ended and why" : "Commitment"}
              defaultValue={draft.text}
              mentions={mentions}
              onChange={(text) =>
                keep({ ...draft, text, key: undefined, unclear })
              }
              focusOnMount
            />
            {explanation ? (
              <FormAlert>
                {explanation}
                {(moved || warns) && (
                  <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-5">
                    {list.rows.map((row) => (
                      <li key={row.id}>
                        <Markdown source={row.text} />
                      </li>
                    ))}
                  </ul>
                )}
              </FormAlert>
            ) : (
              <ErrorAlert error={save.error} />
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => dismiss()}>Cancel</Button>
              <Button
                variant="primary"
                type="submit"
                disabled={stopped || !draft.text.trim()}
              >
                {action}
              </Button>
            </div>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Commitments({
  outcome,
  editable,
}: {
  outcome: Outcome;
  editable: boolean;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const writeTrigger = useWriteTrigger();
  const [form, setForm] = useState<Opened | null>(null);
  const list = useQuery(commitmentsQuery(me.id, outcome.id));
  const { data, error } = list;
  if (data === null) return null;
  const failed = error && !(data && networkFailures.has(error));
  const open = data?.rows.filter((row) => row.settlement === null) ?? [];
  const settled = data?.rows.filter((row) => row.settlement !== null) ?? [];
  const show =
    (id?: CommitmentId) =>
    ({ currentTarget }: MouseEvent<HTMLElement>) =>
      setForm({ id, opener: currentTarget });
  const entries = (commitments: Commitment[]) => (
    <ul className="mt-2 grid gap-2">
      {commitments.map((commitment) => (
        <li
          key={commitment.id}
          className="grid min-w-0 gap-2 rounded-lg border border-line p-3"
        >
          <Texts commitment={commitment} />
          {editable &&
            (commitment.settlement === null ||
              keptPlanDraft(
                me.id,
                "commitment",
                `${outcome.id}/${commitment.id}`,
              )) && (
              <Button
                {...writeTrigger}
                className="justify-self-start"
                onClick={show(commitment.id)}
              >
                {commitment.settlement === null
                  ? "Settle"
                  : "Show your unsaved text"}
              </Button>
            )}
        </li>
      ))}
    </ul>
  );
  return (
    <section aria-labelledby={headingId} className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} tabIndex={-1} className="font-semibold">
          Commitments
        </h2>
        {data && editable && (
          <Button {...writeTrigger} onClick={show()}>
            Write commitment
          </Button>
        )}
      </div>
      {failed ? (
        <FormAlert>
          Commitments could not load.{" "}
          <Button onClick={() => void list.refetch()}>Try again</Button>
        </FormAlert>
      ) : !data ? (
        <LoadingRows />
      ) : open.length === 0 ? (
        <p className="mt-2 text-ink-muted">{none}</p>
      ) : (
        entries(open)
      )}
      {settled.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer underline">
            Settled commitments ({settled.length})
          </summary>
          {entries(settled)}
        </details>
      )}
      {data && form && (
        <CommitmentDialog
          outcome={outcome}
          editable={editable}
          list={data}
          form={form}
          onClose={() => setForm(null)}
        />
      )}
    </section>
  );
}
