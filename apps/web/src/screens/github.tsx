import {
  connectGitHubRoute,
  createGitHubManifestRoute,
  disconnectGitHubRoute,
  type GitHubConnection,
  type ProblemSlug,
  replaceGitHubPrivateKeyRoute,
  replaceGitHubWebhookSecretRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { api, githubConnectionQuery, meQuery } from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { problemMessage } from "../problem-message.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { ConfirmRevoke } from "../ui/confirm-revoke.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useFocusOnMount } from "../ui/use-focus-on-mount.ts";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { shownTime } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";

type Returned = { code?: string; state?: string };

const shown = [githubConnectionQuery.queryKey];
const prose = "text-[13px] text-ink-muted";
const link = "text-ink underline";
const outside = { target: "_blank", rel: "noopener noreferrer" };

export const boundary =
  "Everyone who can read a task sees the title and state of its pull requests from every repository the app is installed on, private ones too, and anyone who can edit a task can link any of them. Anyone who can open a pull request between branches of these repositories can link it to tasks of every Team by naming them, and so change their status, even without an account here: people who can push, members of the organization, and readers of a private repository.";
const unanswered =
  "The server did not answer, so GitHub may or may not be connected. Try again reads the connection first, and sends GitHub's code again only if there is none.";
const keyPlace =
  "in the app's settings on GitHub, under Credentials > Key pairs > New key";
const late =
  "GitHub did not answer the last read, or this server cannot open the stored key. If Read again changes nothing, replace the key below.";
const title = "text-xl font-semibold tracking-tight";
const alertRow = "flex flex-wrap items-center gap-x-3 gap-y-2";

const startAgain =
  "Start again here. If GitHub already created an app, delete it there first.";

const refusals: Partial<Record<ProblemSlug, string>> = {
  "github-state-invalid": `This setup was started in another browser session or more than an hour ago, so nothing was connected. ${startAgain}`,
  "github-refused": `GitHub did not accept the code, so nothing was connected. A code works once and for one hour. ${startAgain}`,
  "github-already-connected":
    "GitHub is already connected. If you created another app on GitHub just now, delete it there.",
  "github-unavailable":
    "GitHub could not be reached, so nothing was connected yet.",
};

function appUrl({ slug }: GitHubConnection): string {
  return `https://github.com/apps/${slug}`;
}

export function GitHubScreen({ returned }: { returned: Returned }) {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <GitHub returned={returned} /> : <NotFound />;
}

function GitHub({ returned: { code, state } }: { returned: Returned }) {
  const navigate = useNavigate();
  const connection = useQuery(githubConnectionQuery);
  const { mutate, reset, ...connect } = useInvalidatingWrite(
    shown,
    (body: Required<Returned>) => api.request(connectGitHubRoute, { body }),
  );
  const [removed, setRemoved] = useState<GitHubConnection | null>(null);
  const sent = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const result = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (code === undefined || state === undefined || sent.current) return;
    sent.current = true;
    void navigate({ to: "/settings/admin/github", search: {}, replace: true });
    mutate({ code, state });
  }, [code, state, navigate, mutate]);
  useEffect(() => {
    if (connect.isSuccess) heading.current?.focus();
    if (connect.isError) result.current?.focus();
  }, [connect.isSuccess, connect.isError]);
  const refusal = isProblem(connect.error) ? connect.error.slug : null;
  const again =
    refusal === null || refusal === "github-unavailable"
      ? connect.variables
      : undefined;
  const tryAgain = async (returned: Required<Returned>) => {
    const read = await connection.refetch();
    if (read.isError) return;
    if (read.data === null) return mutate(returned);
    reset();
    heading.current?.focus();
  };
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header className="grid gap-1">
        <h1 ref={heading} tabIndex={-1} className={title}>
          GitHub
        </h1>
        <p className={prose}>
          Resolay connects to GitHub through an app of its own. The app can read
          pull requests, checks and commit statuses, and it can write nothing.
        </p>
      </header>
      {connect.error === null ? null : (
        <FormAlert>
          <span ref={result} tabIndex={-1} className={alertRow}>
            {refusal === null
              ? unanswered
              : (refusals[refusal] ?? connect.error.message)}
            {again ? (
              <Button onClick={() => void tryAgain(again)}>Try again</Button>
            ) : null}
          </span>
        </FormAlert>
      )}
      {connect.isPending ? (
        <p role="status" className={prose}>
          Connecting to GitHub…
        </p>
      ) : isProblem(connection.error, "workspace-owner-required") ? (
        <p>Only a workspace owner can see or change the GitHub connection.</p>
      ) : connection.data === undefined ? (
        connection.isError ? (
          <LoadError
            error={connection.error}
            onRetry={() => void connection.refetch()}
          />
        ) : (
          <p role="status" className={prose}>
            Loading…
          </p>
        )
      ) : connection.data === null ? (
        <>
          {removed === null ? null : <Removed connection={removed} />}
          <Connect />
        </>
      ) : (
        <Connected connection={connection.data} onRemoved={setRemoved} />
      )}
    </div>
  );
}

function Removed({ connection }: { connection: GitHubConnection }) {
  const notice = useFocusOnMount<HTMLParagraphElement>();
  return (
    <p ref={notice} tabIndex={-1} role="status" className="text-[13px]">
      GitHub is disconnected. The app{" "}
      <a href={appUrl(connection)} className={link} {...outside}>
        {connection.slug}
      </a>{" "}
      still exists on GitHub. To delete it, open its settings there and choose{" "}
      <strong>Advanced</strong>.
    </p>
  );
}

function Connect() {
  const create = useMutation({
    gcTime: 0,
    mutationFn: (organization: string) =>
      api.request(createGitHubManifestRoute, {
        body: organization === "" ? {} : { organization },
      }),
    onSuccess: ({ url, manifest }) => {
      const form = document.createElement("form");
      const field = document.createElement("input");
      Object.assign(form, { method: "post", action: url });
      Object.assign(field, {
        type: "hidden",
        name: "manifest",
        value: manifest,
      });
      form.append(field);
      document.body.append(form);
      form.submit();
    },
  });
  const errors = fieldErrors(create.error);
  return (
    <Section title="Connect">
      <p className={prose}>
        Create a GitHub App for this server, then install it on repositories.{" "}
        {boundary} GitHub asks you to confirm the app's name. Finish there
        within one hour, in this browser.
      </p>
      <form
        className="grid max-w-sm gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          create.mutate(textOf(form, "organization").trim());
        }}
      >
        <TextField
          label="GitHub organization"
          name="organization"
          autoComplete="off"
          hint="Leave it empty to create the app under your own GitHub account."
          error={errorAt(errors, "/organization")}
        />
        {errors.size === 0 ? <ErrorAlert error={create.error} /> : null}
        <div>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            Create GitHub App
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Connected({
  connection,
  onRemoved,
}: {
  connection: GitHubConnection;
  onRemoved: (connection: GitHubConnection) => void;
}) {
  const read = useQuery(githubConnectionQuery);
  const { slug, account, installed, listedAt, repositories } = connection;
  const age = read.dataUpdatedAt - Date.parse(listedAt ?? "");
  const count = `${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`;
  return (
    <>
      <Section title="Repositories">
        <p className={prose}>
          The app{" "}
          <a href={appUrl(connection)} className={link} {...outside}>
            {slug}
          </a>{" "}
          belongs to {account} on GitHub. {boundary} On GitHub, choose{" "}
          <strong>Only select repositories</strong>.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={`${appUrl(connection)}/installations/new`}
            className={buttonStyles(installed ? "secondary" : "primary")}
            {...outside}
          >
            {installed ? "Change repositories on GitHub" : "Install on GitHub"}
          </a>
          <Button onClick={() => void read.refetch()}>Read again</Button>
        </div>
        <p role="status" className={prose}>
          {read.isFetching
            ? "Reading… "
            : read.error &&
              `The last read failed: ${problemMessage(read.error)}. `}
          {listedAt === null
            ? null
            : `${installed ? count : `The app is not installed on ${account}`}, as of ${shownTime(listedAt)}. `}
          {age <= 90_000
            ? "The server asks GitHub at most every 30 seconds."
            : late}
        </p>
        {repositories.length === 0 ? null : (
          <ul
            aria-label="Repositories"
            className={`${rows} max-h-80 overflow-y-auto`}
          >
            {repositories.map(({ id, owner, name, private: hidden }) => (
              <li key={id} className={row}>
                <span className="wrap-anywhere">
                  {owner}/{name}
                </span>
                {hidden ? <span className={prose}>Private</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <ReplaceKey />
      <Webhook lastDeliveryAt={connection.lastDeliveryAt} />
      <Disconnect remove={() => onRemoved(connection)} />
    </>
  );
}

function SecretReplaced() {
  const notice = useFocusOnMount<HTMLParagraphElement>();
  return (
    <p ref={notice} tabIndex={-1} role="status" className="text-[13px]">
      GitHub has the new secret. The old one stays valid for one more hour.
    </p>
  );
}

function Webhook({ lastDeliveryAt }: Pick<GitHubConnection, "lastDeliveryAt">) {
  const replace = useInvalidatingWrite(shown, () =>
    api.request(replaceGitHubWebhookSecretRoute, {}),
  );
  return (
    <Section title="Webhook">
      <p className={prose}>
        Resolay reads open pull requests every 5 minutes. With the webhook, a
        change arrives within seconds. Let GitHub reach{" "}
        <code className="wrap-anywhere">
          {location.origin}/integrations/github/webhook
        </code>
        , choose <strong>New secret</strong>, and then set the webhook to active
        in the app's settings on GitHub.
      </p>
      <p className={prose}>
        {lastDeliveryAt === null
          ? "No signed delivery has arrived yet."
          : `Last signed delivery: ${shownTime(lastDeliveryAt)}.`}
      </p>
      {isProblem(replace.error, "github-refused") &&
      replace.error.problem.detail === undefined ? (
        <FormAlert>
          GitHub did not accept the app's key, or this server cannot open it, so
          the secret was not replaced. Replace the key above, then try again.
        </FormAlert>
      ) : (
        <ErrorAlert error={replace.error} />
      )}
      {replace.isSuccess ? <SecretReplaced /> : null}
      <div>
        <Button
          aria-disabled={replace.isPending}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (!replace.isPending) replace.mutate(undefined);
          }}
        >
          New secret
        </Button>
      </div>
    </Section>
  );
}

function ReplaceKey() {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const stored = useRef<HTMLParagraphElement>(null);
  const replace = useInvalidatingWrite(shown, (form: HTMLFormElement) =>
    api
      .request(replaceGitHubPrivateKeyRoute, {
        body: { privateKey: textOf(new FormData(form), "privateKey") },
      })
      .then(() => form.reset()),
  );
  useEffect(() => {
    if (replace.isSuccess) stored.current?.focus();
    if (replace.isError) field.current?.focus();
  }, [replace.isSuccess, replace.isError]);
  return (
    <Section title="Private key">
      <p className={prose}>
        To replace the key, make a new one {keyPlace}, and paste the contents of
        the file. Resolay stores it only if GitHub confirms that it belongs to
        this app.
      </p>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          replace.mutate(event.currentTarget);
        }}
      >
        <div className="grid gap-1.5">
          <label htmlFor={id} className="text-[13px] font-medium">
            New private key
          </label>
          <textarea
            id={id}
            ref={field}
            name="privateKey"
            rows={4}
            required
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 rounded-md border border-field-boundary bg-surface p-2.5 font-mono text-xs"
          />
        </div>
        {isProblem(replace.error, "github-refused") ? (
          <FormAlert>
            GitHub did not accept this key for the app. Make a new one{" "}
            {keyPlace}.
          </FormAlert>
        ) : (
          <ErrorAlert error={replace.error} />
        )}
        {replace.isSuccess ? (
          <p ref={stored} tabIndex={-1} role="status" className="text-[13px]">
            The new key is stored. Delete the old key on GitHub.
          </p>
        ) : null}
        <div>
          <Button type="submit" disabled={replace.isPending}>
            Replace key
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Disconnect({ remove }: { remove: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const disconnect = useInvalidatingWrite(shown, () =>
    api.request(disconnectGitHubRoute, {}).then(remove),
  );
  return (
    <Section title="Disconnect">
      <div>
        <ConfirmRevoke
          confirming={confirming}
          setConfirming={setConfirming}
          revoke={disconnect}
          onRevoke={() => disconnect.mutate(undefined)}
          action="Disconnect"
          actionLabel="Disconnect GitHub"
          title="Disconnect GitHub?"
          description="This server deletes the app's key and the list of repositories. The app stays on GitHub."
        />
      </div>
    </Section>
  );
}
