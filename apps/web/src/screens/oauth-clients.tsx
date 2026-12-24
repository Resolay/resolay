import {
  type AdminOAuthClient,
  type OAuthAccess,
  type RegisterAdminOAuthClient,
  registerAdminOAuthClientRoute,
  rotateAdminOAuthClientSecretRoute,
  type UpdateOAuthClientPolicy,
  updateAdminOAuthClientRoute,
  updateOAuthClientPolicyRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  adminOAuthClientQuery,
  adminOAuthClientsQuery,
  api,
  meQuery,
  oauthClientApprovalsQuery,
  oauthClientPolicyQuery,
  oauthGrantsQuery,
} from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { KeyCell, KeyRow, KeyTable } from "../ui/key-table.tsx";
import { ShownOnce } from "../ui/shown-once.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";
import { ApprovedMetadataDocuments } from "./oauth-client-approval.tsx";
import {
  ClientId,
  grantCount,
  localRedirect,
  Redirects,
} from "./oauth-client-details.tsx";

import {
  MaximumAccessChoices,
  MaximumAccessRow,
} from "./oauth-client-maximum-access.tsx";

type PendingSecret = { id: string; secret: string };
const NewClientSecret = createContext<RefObject<PendingSecret | null> | null>(
  null,
);

const redirectHint =
  "Exact URIs. Each is https, http on 127.0.0.1, [::1] or localhost, or an app scheme such as com.example.app:/callback.";
const secretMethodLabels = {
  client_secret_basic: "Authorization header",
  client_secret_post: "Request body",
} as const;

function connectionCount({ grants, people }: AdminOAuthClient["connections"]) {
  return `${grants} grants, ${people} approvers`;
}

function typeOf(client: AdminOAuthClient) {
  return client.tokenEndpointAuthMethod === "none" ? "Public" : "Confidential";
}

export function OAuthClientSettings() {
  const secret = useRef<PendingSecret | null>(null);
  return (
    <NewClientSecret value={secret}>
      <Outlet />
    </NewClientSecret>
  );
}

export async function loadOAuthClients(queryClient: QueryClient) {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(adminOAuthClientsQuery),
    queryClient.ensureQueryData(oauthClientPolicyQuery),
    queryClient.ensureQueryData(oauthClientApprovalsQuery),
  ]);
}

export function OAuthClientsScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <OAuthClients /> : <NotFound />;
}

function OAuthClients() {
  const { data: clients } = useSuspenseQuery(adminOAuthClientsQuery);
  return (
    <section
      aria-label="OAuth clients"
      className="mx-auto grid max-w-3xl grid-cols-1 gap-3 px-6 py-8"
    >
      <header>
        <h1 className="text-xl font-semibold tracking-tight">OAuth clients</h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Manage the MCP clients that people connect with OAuth sign-in.
        </p>
      </header>
      <DynamicRegistrationStatus />
      <AllowedClientsMode />
      {clients.length === 0 ? (
        <p className="text-[13px] text-ink-muted">
          No OAuth clients registered.
        </p>
      ) : (
        <KeyTable
          actions={false}
          columns={[
            "Name",
            "Client ID",
            "Type",
            "Status",
            "Connections",
            "Added by",
            "Added",
          ]}
        >
          {clients.map((client) => (
            <KeyRow key={client.id}>
              <KeyCell column="Name" wrap="anywhere">
                <Link
                  to="/settings/admin/oauth-clients/$id"
                  params={{ id: client.id }}
                  className="font-medium hover:underline"
                >
                  {client.name}
                </Link>
              </KeyCell>
              <KeyCell column="Client ID" wrap="anywhere">
                <ClientId id={client.id} />
              </KeyCell>
              <KeyCell column="Type">{typeOf(client)}</KeyCell>
              <KeyCell column="Status">
                {client.disabled ? "Disabled" : "Enabled"}
              </KeyCell>
              <KeyCell column="Connections">
                {connectionCount(client.connections)}
              </KeyCell>
              <KeyCell column="Added by" wrap="anywhere">
                {client.createdBy.displayName}
              </KeyCell>
              <KeyCell column="Added">
                <When at={client.createdAt} />
              </KeyCell>
            </KeyRow>
          ))}
        </KeyTable>
      )}
      <NewOAuthClient />
      <ApprovedMetadataDocuments />
    </section>
  );
}

function DynamicRegistrationStatus() {
  const {
    data: { dynamicRegistration, registeredClientsOnly },
  } = useSuspenseQuery(oauthClientPolicyQuery);
  const { configured, accepting, acceptsWhenAnyClient } = dynamicRegistration;
  const paused = acceptsWhenAnyClient && registeredClientsOnly;
  const status = accepting ? "On" : paused ? "Paused" : "Off";
  return (
    <div className="grid gap-1">
      <dl className="flex items-center gap-2 text-[13px]">
        <dt className="font-medium">Dynamic client registration</dt>
        <dd>{status}</dd>
      </dl>
      <p className="text-xs text-ink-muted">
        {accepting
          ? "On. MCP clients may register themselves at /oauth/register without signing in, because the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28. To turn it off, remove the variable and restart the server; clients that already registered keep working."
          : paused
            ? "Paused. The server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, but registration does not accept while only OAuth clients allowed by an admin may sign in. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28."
            : configured
              ? "Off. The server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, but OAuth sign-in needs an https public URL, so MCP clients cannot register. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28."
              : "Off. MCP clients cannot register themselves at /oauth/register. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28; MCP clients use a client ID metadata document instead. To turn it on, set RESOLAY_OAUTH_CLIENT_REGISTRATION=on and restart the server."}
      </p>
    </div>
  );
}

const allowedClientsLabel = "Only OAuth clients allowed by an admin";

function AllowedClientsMode() {
  const { data: policy } = useSuspenseQuery(oauthClientPolicyQuery);
  const hint = useId();
  const control = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [choice, choose] = useState<boolean | null>(null);
  const queryClient = useQueryClient();
  const counts = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery({ ...oauthClientPolicyQuery, staleTime: 0 }),
  });
  const update = useInvalidatingWrite(
    [oauthClientPolicyQuery.queryKey, oauthGrantsQuery.queryKey],
    (body: UpdateOAuthClientPolicy) =>
      api.request(updateOAuthClientPolicyRoute, { body }),
  );
  const current = counts.data;
  const resumes = current?.dynamicRegistration.acceptsWhenAnyClient ?? false;
  const affected = current ? grantCount(current.refusedInMode) : "";
  return (
    <div className="grid gap-1">
      <label className="flex items-center gap-2 text-[13px] font-medium">
        <input
          ref={control}
          type="checkbox"
          role="switch"
          checked={policy.registeredClientsOnly}
          aria-checked={policy.registeredClientsOnly}
          aria-describedby={hint}
          disabled={update.isPending}
          onChange={(event) => {
            counts.reset();
            update.reset();
            choose(event.currentTarget.checked);
            counts.mutate();
          }}
        />
        {allowedClientsLabel}
      </label>
      <p id={hint} className="text-xs text-ink-muted">
        MCP clients sign in only with a client registered below, or with a
        metadata document approved below, through the redirect URIs it was
        approved with. Personal API keys and agents are not affected.
      </p>
      <Dialog
        open={choice !== null}
        onOpenChange={(open) => {
          if (!open) choose(null);
        }}
      >
        {choice !== null && (
          <DialogContent
            title={
              choice
                ? `Turn on ${allowedClientsLabel}?`
                : "Allow any MCP client again?"
            }
            {...(!current
              ? {}
              : {
                  description: choice
                    ? `${affected} use clients that an admin did not register or approve, or redirect URIs that an approval does not list. They stop working at once. They are kept, and work again if you turn this off before they expire.`
                    : `Clients whose metadata document is not approved, approved documents through redirect URIs their approval does not list, and clients that registered themselves can sign in again. ${affected} that have not expired work again.`,
                })}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cancel.current?.focus();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              control.current?.focus();
            }}
          >
            {counts.isPending && <p>Checking connections…</p>}
            {choice && current?.dynamicRegistration.accepting && (
              <p>
                Dynamic client registration stops accepting while this is on.
              </p>
            )}
            {!choice && current && (
              <p>
                {resumes
                  ? "Dynamic client registration accepts again, because the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on. To keep it off, remove the variable and restart the server."
                  : "Dynamic client registration stays off."}
              </p>
            )}
            {choice &&
              current?.allowList.registeredClients === 0 &&
              current.allowList.approvedDocuments === 0 && (
                <p>
                  No OAuth client is registered and no metadata document is
                  approved, so no MCP client can sign in with OAuth until you
                  register a client or approve a document. Personal API keys
                  keep working.
                </p>
              )}
            <ErrorAlert error={counts.error ?? update.error} />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button ref={cancel} disabled={update.isPending}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={current === undefined || update.isPending}
                onClick={() =>
                  update.mutate(
                    choice
                      ? { registeredClientsOnly: true }
                      : {
                          registeredClientsOnly: false,
                          dynamicRegistrationResumes: resumes,
                        },
                    {
                      onSuccess: () => choose(null),
                      onError: (error) => {
                        if (isProblem(error, "oauth-registration-changed")) {
                          counts.reset();
                          counts.mutate();
                        }
                      },
                    },
                  )
                }
              >
                {choice
                  ? "Turn on"
                  : resumes
                    ? "Turn off and allow registration"
                    : "Turn off"}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function NewOAuthClient() {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <div>
        <DialogTrigger asChild>
          <Button variant="primary">New OAuth client</Button>
        </DialogTrigger>
      </div>
      <DialogContent title="New OAuth client">
        <RegistrationForm onRegistered={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RegistrationForm({ onRegistered }: { onRegistered: () => void }) {
  const [confidential, setConfidential] = useState(false);
  const [maximumAccess, setMaximumAccess] = useState<OAuthAccess>("full");
  const [redirects, setRedirects] = useState("");
  const redirectId = useId();
  const navigate = useNavigate();
  const pendingSecret = useContext(NewClientSecret);
  const queryClient = useQueryClient();
  const redirectUris = redirects
    .split(/\r?\n/)
    .map((uri) => uri.trim())
    .filter(Boolean);
  const register = useMutation({
    gcTime: 0,
    mutationFn: async (body: RegisterAdminOAuthClient) => {
      const { clientSecret, ...client } = await api.request(
        registerAdminOAuthClientRoute,
        { body },
      );
      if (pendingSecret && clientSecret !== null)
        pendingSecret.current = { id: client.id, secret: clientSecret };
      queryClient.setQueryData(
        adminOAuthClientQuery(client.id).queryKey,
        client,
      );
      void queryClient.invalidateQueries({
        queryKey: adminOAuthClientsQuery.queryKey,
        exact: true,
      });
      onRegistered();
      await navigate({
        to: "/settings/admin/oauth-clients/$id",
        params: { id: client.id },
      });
    },
  });
  const errors = fieldErrors(register.error);
  const redirectError = errorAt(errors, "/redirectUris");
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        register.mutate({
          name: textOf(form, "name"),
          redirectUris,
          maximumAccess,
          tokenEndpointAuthMethod: confidential
            ? textOf(form, "tokenEndpointAuthMethod") === "client_secret_post"
              ? "client_secret_post"
              : "client_secret_basic"
            : "none",
        });
      }}
    >
      <ErrorAlert error={errors.size === 0 ? register.error : null} />
      <TextField
        label="Name"
        name="name"
        required
        maxLength={200}
        error={errors.get("/name")}
      />
      <div className="grid gap-1.5">
        <label htmlFor={redirectId} className="text-[13px] font-medium">
          Redirect URIs
        </label>
        <textarea
          id={redirectId}
          rows={3}
          required
          value={redirects}
          aria-invalid={redirectError !== undefined}
          aria-describedby={`${redirectId}-hint${redirectError ? ` ${redirectId}-error` : ""}`}
          onChange={(event) => setRedirects(event.currentTarget.value)}
          className="min-w-0 rounded-md border border-field-boundary bg-surface p-2.5 text-sm"
        />
        <p id={`${redirectId}-hint`} className="text-xs text-ink-muted">
          {redirectHint}
        </p>
        {redirectError && (
          <p id={`${redirectId}-error`} className="text-xs text-danger">
            {redirectError}
          </p>
        )}
        {!confidential && (
          <Redirects uris={redirectUris.filter(localRedirect)} publicClient />
        )}
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-[13px] font-medium">Client type</legend>
        <ClientType
          label="Public"
          checked={!confidential}
          onChange={() => setConfidential(false)}
          hint="Runs on a person's device or in a browser, and keeps no secret."
        />
        <ClientType
          label="Confidential"
          checked={confidential}
          onChange={() => setConfidential(true)}
          hint="Runs on a server, and signs in with a secret."
        />
      </fieldset>
      {confidential && (
        <SelectField
          label="Sends its secret in"
          name="tokenEndpointAuthMethod"
          error={errors.get("/tokenEndpointAuthMethod")}
        >
          <option value="client_secret_basic">Authorization header</option>
          <option value="client_secret_post">Request body</option>
        </SelectField>
      )}
      <MaximumAccessChoices value={maximumAccess} onChange={setMaximumAccess} />
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button disabled={register.isPending}>Cancel</Button>
        </DialogClose>
        <Button type="submit" variant="primary" disabled={register.isPending}>
          Register
        </Button>
      </div>
    </form>
  );
}

function ClientType({
  label,
  checked,
  hint,
  onChange,
}: {
  label: string;
  checked: boolean;
  hint: string;
  onChange: () => void;
}) {
  const id = useId();
  return (
    <div>
      <label className="flex items-center gap-2 text-[13px]">
        <input
          type="radio"
          name="client-type"
          checked={checked}
          onChange={onChange}
          aria-describedby={id}
        />
        {label}
      </label>
      <p id={id} className="pl-5 text-xs text-ink-muted">
        {hint}
      </p>
    </div>
  );
}

export async function loadOAuthClient(queryClient: QueryClient, id: string) {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role === "admin")
    await queryClient.ensureQueryData(adminOAuthClientQuery(id));
}

export function OAuthClientScreen({ id }: { id: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? (
    <OAuthClientOrNotFound key={id} id={id} />
  ) : (
    <NotFound />
  );
}

function OAuthClientOrNotFound({ id }: { id: string }) {
  const { data: client } = useSuspenseQuery(adminOAuthClientQuery(id));
  return client ? <OAuthClientDetail client={client} /> : <NotFound />;
}

function OAuthClientDetail({ client }: { client: AdminOAuthClient }) {
  const { id, name, tokenEndpointAuthMethod: method } = client;
  const pendingSecret = useContext(NewClientSecret);
  const [secret, setSecret] = useState<string | null>(null);
  useEffect(() => {
    if (pendingSecret?.current?.id === id) {
      setSecret(pendingSecret.current.secret);
      pendingSecret.current = null;
    }
  }, [id, pendingSecret]);

  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-8 px-6 py-8">
      <header className="grid gap-3">
        <nav aria-label="Breadcrumb">
          <Link
            to="/settings/admin/oauth-clients"
            className="text-[13px] text-ink-muted hover:underline"
          >
            OAuth clients
          </Link>
        </nav>
        <h1 className="break-words text-xl font-semibold tracking-tight">
          {name}
        </h1>
      </header>
      {secret !== null && (
        <ShownOnce key={secret} label="Client secret" value={secret} />
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-[13px] [&>dt]:text-ink-muted">
        <dt>Client ID</dt>
        <dd>
          <ClientId id={id} />
        </dd>
        <dt>Type</dt>
        <dd>{typeOf(client)}</dd>
        {method !== "none" && (
          <>
            <dt>Sends its secret in</dt>
            <dd>{secretMethodLabels[method]}</dd>
          </>
        )}
        <dt>Redirect URIs</dt>
        <dd>
          <Redirects
            uris={client.redirectUris}
            publicClient={method === "none"}
          />
        </dd>
        <MaximumAccessRow client={client} />
        <dt>Status</dt>
        <dd>{client.disabled ? "Disabled" : "Enabled"}</dd>
        <dt>Added by</dt>
        <dd>{client.createdBy.displayName}</dd>
        <dt>Added</dt>
        <dd>
          <When at={client.createdAt} />
        </dd>
        <dt>Connections</dt>
        <dd>{connectionCount(client.connections)}</dd>
        <dt>Last used</dt>
        <dd>{client.lastUsedAt ? <When at={client.lastUsedAt} /> : "Never"}</dd>
      </dl>
      {method === "none" && (
        <p className="text-[13px] text-ink-muted">
          A public client's ID is not a secret. Anyone can send it, so it does
          not prove which app is calling. The redirect URIs decide where an
          approval goes.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {method !== "none" && <RotateSecret id={id} onRotated={setSecret} />}
        <ClientStatus client={client} />
      </div>
    </div>
  );
}

function RotateSecret({
  id,
  onRotated,
}: {
  id: string;
  onRotated: (secret: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const rotate = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const { clientSecret } = await api.request(
        rotateAdminOAuthClientSecretRoute,
        { params: { id } },
      );
      onRotated(clientSecret);
      setOpen(false);
    },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>Rotate secret</Button>
      </DialogTrigger>
      <DialogContent
        title="Rotate secret"
        description="The current secret stops working at once. People stay connected, and the client needs the new secret for its next refresh."
      >
        <ErrorAlert error={rotate.error} />
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button disabled={rotate.isPending}>Cancel</Button>
          </DialogClose>
          <Button
            variant="primary"
            disabled={rotate.isPending}
            onClick={() => rotate.mutate()}
          >
            Rotate secret
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ClientStatus({ client }: { client: AdminOAuthClient }) {
  const { id, name, disabled } = client;
  const [open, setOpen] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const counts = useMutation({
    mutationFn: async () =>
      (
        await queryClient.fetchQuery({
          ...adminOAuthClientQuery(id),
          staleTime: 0,
        })
      )?.connections ?? null,
  });
  const update = useInvalidatingWrite(
    [adminOAuthClientQuery(id).queryKey, adminOAuthClientsQuery.queryKey],
    (disabled: boolean) =>
      api.request(updateAdminOAuthClientRoute, {
        params: { id },
        body: { disabled },
      }),
  );
  if (disabled)
    return (
      <div className="grid gap-2">
        <Button
          disabled={update.isPending}
          onClick={() => update.mutate(false)}
        >
          Enable client
        </Button>
        <ErrorAlert error={update.error} />
      </div>
    );
  const current = counts.data;
  const description =
    current == null
      ? undefined
      : current.grants === 0
        ? "Nobody is connected with this client. Nobody can connect with it while it is disabled."
        : `${current.grants} grants of ${current.people} approvers end at once, and their tokens stop working. Nobody can connect with this client while it is disabled. Enabling it again does not bring the connections back.`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) counts.mutate();
      }}
    >
      <DialogTrigger asChild>
        <Button>Disable client</Button>
      </DialogTrigger>
      <DialogContent
        title={`Disable ${name}?`}
        {...(description === undefined ? {} : { description })}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        {counts.isPending && (
          <p className="text-[13px] text-ink-muted">Checking connections…</p>
        )}
        <ErrorAlert error={counts.error ?? update.error} />
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button ref={cancel} disabled={update.isPending}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant="primary"
            disabled={counts.isPending || current == null || update.isPending}
            onClick={() =>
              update.mutate(true, { onSuccess: () => setOpen(false) })
            }
          >
            Disable client
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
