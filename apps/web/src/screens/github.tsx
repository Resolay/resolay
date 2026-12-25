import {
  connectGitHubRoute,
  createGitHubManifestRoute,
  disconnectGitHubRoute,
  type GitHubConnection,
  type ProblemSlug,
  replaceGitHubPrivateKeyRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { api, githubConnectionQuery, meQuery } from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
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

type Returned = { code: string; state: string };

const shown = [githubConnectionQuery.queryKey];
const prose = "text-[13px] text-ink-muted";
const link = "text-ink underline";
const outside = { target: "_blank", rel: "noopener noreferrer" };

const boundary =
  "Everyone who can read a task sees the title and state of its pull requests from the repositories you choose, private ones too, and anyone who can edit a task can link any of them.";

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

export async function loadGitHub(queryClient: QueryClient): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await queryClient.fetchQuery(githubConnectionQuery).catch(() => {});
}

export function GitHubScreen({ returned }: { returned: Returned | null }) {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <GitHub returned={returned} /> : <NotFound />;
}

function GitHub({ returned }: { returned: Returned | null }) {
  const navigate = useNavigate();
  const connection = useQuery(githubConnectionQuery);
  const { mutate, ...connect } = useInvalidatingWrite(shown, (body: Returned) =>
    api.request(connectGitHubRoute, { body }),
  );
  const [removed, setRemoved] = useState<GitHubConnection | null>(null);
  const sent = useRef(false);
  useEffect(() => {
    if (returned === null || sent.current) return;
    sent.current = true;
    void navigate({ to: "/settings/admin/github", search: {}, replace: true });
    mutate(returned);
  }, [returned, navigate, mutate]);
  const refusal = isProblem(connect.error) ? connect.error.slug : null;
  const again =
    refusal === "github-unavailable" ? connect.variables : undefined;
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header className="grid gap-1">
        <h1 className="text-xl font-semibold tracking-tight">GitHub</h1>
        <p className={prose}>
          Resolay connects to GitHub through an app of its own. The app can read
          pull requests, checks and commit statuses, and it can write nothing.
        </p>
      </header>
      {connect.error === null ? null : (
        <FormAlert>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {(refusal && refusals[refusal]) ?? connect.error.message}
            {again ? (
              <Button onClick={() => mutate(again)}>Try again</Button>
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
        ) : null
      ) : connection.data === null ? (
        <>
          {removed === null ? null : <Removed connection={removed} />}
          <Connect />
        </>
      ) : (
        <Connected
          connection={connection.data}
          read={() => void connection.refetch()}
          onRemoved={setRemoved}
        />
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

function postTo(url: string, manifest: string) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = url;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

function Connect() {
  const create = useMutation({
    mutationFn: (organization: string) =>
      api.request(createGitHubManifestRoute, {
        body: organization === "" ? {} : { organization },
      }),
    onSuccess: ({ url, manifest }) => postTo(url, manifest),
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
  read,
  onRemoved,
}: {
  connection: GitHubConnection;
  read: () => void;
  onRemoved: (connection: GitHubConnection) => void;
}) {
  const { slug, account, installed, listedAt, repositories } = connection;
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
          <Button onClick={read}>Read again</Button>
        </div>
        <p role="status" className={prose}>
          {listedAt === null
            ? "GitHub has not answered with a list yet."
            : `${installed ? count : `The app is not installed on ${account}`}, as of ${shownTime(listedAt)}.`}{" "}
          The server asks GitHub at most every 30 seconds.
        </p>
        {repositories.length === 0 ? null : (
          <ul aria-label="Repositories" className={rows}>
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
      <Disconnect remove={() => onRemoved(connection)} />
    </>
  );
}

function ReplaceKey() {
  const id = useId();
  const replace = useMutation({
    mutationFn: (form: HTMLFormElement) =>
      api
        .request(replaceGitHubPrivateKeyRoute, {
          body: { privateKey: textOf(new FormData(form), "privateKey") },
        })
        .then(() => form.reset()),
  });
  return (
    <Section title="Private key">
      <p className={prose}>
        To replace the key, generate a private key in the app's settings on
        GitHub and paste the contents of the file. Resolay stores it only if
        GitHub confirms that it belongs to this app.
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
            name="privateKey"
            rows={4}
            required
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 rounded-md border border-field-boundary bg-surface p-2.5 font-mono text-xs"
          />
        </div>
        <ErrorAlert error={replace.error} />
        {replace.isSuccess ? (
          <p role="status" className="text-[13px]">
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
      <p className={prose}>
        Disconnecting deletes the app's key and the list of repositories from
        this server. The app stays on GitHub until you delete it there.
      </p>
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
