import {
  type CreatePersonalAccessToken,
  createTokenRoute,
  type IdentityLinkResult,
  type LinkedIdentity,
  linkIdentityRoute,
  type PersonalAccessToken,
  revokeTokenRoute,
  type SsoProviderSummary,
  scopesHeldBy,
  unlinkIdentityRoute,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useId, useState } from "react";
import {
  api,
  hasPasswordQuery,
  instanceQuery,
  linkedIdentitiesQuery,
  meQuery,
  personalApiKeysQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import {
  type Access,
  createKeyBody,
  defaultExpiry,
  expiryChoices,
  scopeLabels,
} from "../personal-api-keys.ts";
import {
  linkResultNotice,
  signInMethodsOf,
  type Unlink,
} from "../sign-in-methods.ts";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";

export type LinkResultSearch = { link?: string; result?: IdentityLinkResult };

export function loadSecurityAndAccess(queryClient: QueryClient) {
  return Promise.all([
    queryClient.ensureQueryData(personalApiKeysQuery),
    queryClient.ensureQueryData(instanceQuery),
    queryClient.ensureQueryData(hasPasswordQuery),
    queryClient.ensureQueryData(linkedIdentitiesQuery),
  ]);
}

export function SecurityAndAccessScreen({
  linkResult,
}: {
  linkResult: LinkResultSearch;
}) {
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">
          Security &amp; access
        </h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Manage your account security and access.
        </p>
      </header>
      <Section title="Sign-in methods">
        <p className="-mt-2 text-[13px] text-ink-muted">
          The ways you can sign in to your account.
        </p>
        <LinkResult search={linkResult} />
        <SignInMethodList />
      </Section>
      <Section title="Personal API keys">
        <p className="-mt-2 text-[13px] text-ink-muted">
          Create API keys for your account with specific permissions.
        </p>
        <NewKey />
        <Keys />
      </Section>
    </div>
  );
}

function NewKey() {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const offered = [...scopesHeldBy(me.role)];
  const [access, setAccess] = useState<Access>("full");
  const [secret, setSecret] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: async (body: CreatePersonalAccessToken): Promise<void> => {
      const { secret } = await api.request(createTokenRoute, { body });
      setSecret(secret);
    },
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: personalApiKeysQuery.queryKey,
      }),
  });
  const errors = fieldErrors(create.error);
  const fullAccessHint = useId();
  return (
    <>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          const checked = data.getAll("scopes");
          const body = createKeyBody(
            {
              name: textOf(data, "name"),
              access,
              checkedScopes: offered.filter((scope) => checked.includes(scope)),
              expiry:
                expiryChoices.find(
                  (expiry) => expiry.value === textOf(data, "expiry"),
                ) ?? defaultExpiry,
            },
            me.role,
          );
          create.mutate(body, {
            onSuccess: () => {
              form.reset();
              setAccess("full");
            },
          });
        }}
      >
        <TextField
          label="Name"
          name="name"
          required
          maxLength={100}
          error={errors.get("/name")}
        />
        <fieldset className="grid gap-2">
          <legend className="mb-1.5 text-[13px] font-medium">
            Permissions
          </legend>
          <div className="grid gap-0.5">
            <label className="flex min-h-6 items-center gap-2 text-[13px]">
              <input
                type="radio"
                name="access"
                value="full"
                checked={access === "full"}
                onChange={() => setAccess("full")}
                aria-describedby={fullAccessHint}
              />
              Full access
            </label>
            <p id={fullAccessHint} className="pl-5 text-xs text-ink-muted">
              Access to all the data your account can access.
            </p>
          </div>
          <label className="flex min-h-6 items-center gap-2 text-[13px]">
            <input
              type="radio"
              name="access"
              value="restricted"
              checked={access === "restricted"}
              onChange={() => setAccess("restricted")}
            />
            Only selected permissions
          </label>
          <div className="grid gap-1.5 pl-5">
            {offered.map((scope) => (
              <label
                key={scope}
                className="flex min-h-6 items-center gap-2 text-[13px] has-disabled:text-ink-faint"
              >
                <input
                  type="checkbox"
                  name="scopes"
                  value={scope}
                  disabled={access === "full"}
                />
                {scopeLabels[scope]}
              </label>
            ))}
          </div>
          {errors.has("/scopes") ? (
            <p className="text-xs text-danger">
              Choose at least one permission.
            </p>
          ) : null}
        </fieldset>
        <SelectField
          label="Expiration"
          name="expiry"
          defaultValue={defaultExpiry.value}
        >
          {expiryChoices.map((expiry) => (
            <option key={expiry.value} value={expiry.value}>
              {expiry.label}
            </option>
          ))}
        </SelectField>
        {errors.size === 0 ? <ErrorAlert error={create.error} /> : null}
        <div>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            Create API key
          </Button>
        </div>
      </form>
      {secret === null ? null : (
        <ShownOnce secret={secret} onDone={() => setSecret(null)} />
      )}
    </>
  );
}

function ShownOnce({ secret, onDone }: { secret: string; onDone: () => void }) {
  return (
    <div
      role="status"
      className="grid gap-2 rounded-md border border-line bg-hover/60 p-3 text-[13px]"
    >
      <p>Copy your API key now. You will not see it again.</p>
      <div className="flex items-center gap-3">
        <code className="min-w-0 flex-1 break-all font-mono text-xs">
          {secret}
        </code>
        <CopyButton label="Copy API key" value={secret} />
      </div>
      <div>
        <Button onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

const cell = "px-3 py-1.5 font-normal";

function Keys() {
  const { data: keys } = useSuspenseQuery(personalApiKeysQuery);
  if (keys.length === 0) {
    return <p className="text-[13px] text-ink-muted">No API keys.</p>;
  }
  return (
    <div className={`${rows} overflow-x-auto`}>
      <table className="key-table w-full text-left text-[13px]">
        <thead className="text-xs text-ink-muted">
          <tr className="border-line border-b">
            <th className={cell}>Name</th>
            <th className={cell}>Prefix</th>
            <th className={cell}>Permissions</th>
            <th className={cell}>Created</th>
            <th className={cell}>Expires</th>
            <th className={cell}>Last used</th>
            <th className={`${cell}`}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {keys.map((apiKey) => (
            <tr
              key={apiKey.id}
              className="border-line border-b last:border-b-0"
            >
              <td data-label="Name" className={`${cell} font-medium`}>
                {apiKey.name}
              </td>
              <td data-label="Prefix" className={cell}>
                <code className="font-mono text-xs text-ink-muted">
                  {apiKey.prefix}…
                </code>
              </td>
              <td
                data-label="Permissions"
                className={`${cell} whitespace-normal text-ink-muted`}
              >
                {apiKey.scopes.map((scope) => scopeLabels[scope]).join(", ")}
              </td>
              <td data-label="Created" className={cell}>
                <When at={apiKey.createdAt} />
              </td>
              <td data-label="Expires" className={cell}>
                {apiKey.expiresAt === null ? (
                  <span className="text-xs text-ink-muted">Never</span>
                ) : (
                  <When at={apiKey.expiresAt} />
                )}
              </td>
              <td data-label="Last used" className={cell}>
                {apiKey.lastUsedAt === null ? (
                  <span className="text-xs text-ink-muted">Not yet</span>
                ) : (
                  <When at={apiKey.lastUsedAt} />
                )}
              </td>
              <td className={`${cell} text-right`}>
                <RevokeKey apiKey={apiKey} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RevokeKey({ apiKey }: { apiKey: PersonalAccessToken }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const revoke = useMutation({
    mutationFn: () =>
      api.request(revokeTokenRoute, { params: { id: apiKey.id } }),
    onSuccess: () => {
      setConfirming(false);
      return queryClient.invalidateQueries({
        queryKey: personalApiKeysQuery.queryKey,
      });
    },
  });
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) revoke.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" aria-label={`Revoke ${apiKey.name}`}>
          Revoke
        </Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent
          title="Revoke API key"
          description={`${apiKey.name} stops working at once.`}
        >
          <div className="grid gap-4">
            <ErrorAlert error={revoke.error} />
            <Button
              variant="primary"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate()}
            >
              Revoke
            </Button>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function useProviderName(): (slug: string) => string {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const { data: identities } = useSuspenseQuery(linkedIdentitiesQuery);
  return (slug) =>
    [
      ...instance.ssoProviders,
      ...identities.map((linked) => linked.provider),
    ].find((provider) => provider.slug === slug)?.displayName ?? slug;
}

function LinkResult({ search }: { search: LinkResultSearch }) {
  const providerName = useProviderName();
  if (search.link === undefined || search.result === undefined) return null;
  const notice = linkResultNotice(search.result, providerName(search.link));
  return notice.tone === "success" ? (
    <p
      role="status"
      className="rounded-md border border-line bg-hover/60 px-3 py-2 text-[13px]"
    >
      {notice.text}
    </p>
  ) : (
    <FormAlert>{notice.text}</FormAlert>
  );
}

function SignInMethodList() {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const { data: hasPassword } = useSuspenseQuery(hasPasswordQuery);
  const { data: identities } = useSuspenseQuery(linkedIdentitiesQuery);
  const methods = signInMethodsOf({
    hasPassword,
    passwordSignIn: instance.passwordSignIn,
    breakGlass: me.breakGlass,
    identities,
    enabledProviders: instance.ssoProviders,
  });
  return (
    <ul className={rows} aria-label="Sign-in methods">
      {methods.password === null ? null : (
        <li className={row}>
          <div className="grid min-w-0 flex-1 gap-0.5">
            <span className="font-medium">Password</span>
            {methods.password.counts ? null : (
              <span className="text-xs text-ink-muted">
                Password sign-in is off in this workspace, so your password does
                not sign you in.
              </span>
            )}
          </div>
        </li>
      )}
      {methods.identities.map(({ identity, unlink }) => (
        <IdentityRow key={identity.id} identity={identity} unlink={unlink} />
      ))}
      {methods.linkable.map((provider) => (
        <li key={provider.slug} className={row}>
          <span className="min-w-0 flex-1 font-medium">
            {provider.displayName}
          </span>
          <LinkProvider provider={provider} />
        </li>
      ))}
    </ul>
  );
}

function IdentityRow({
  identity,
  unlink,
}: {
  identity: LinkedIdentity;
  unlink: Unlink;
}) {
  const reasonId = useId();
  return (
    <li className={row}>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-medium">{identity.provider.displayName}</span>
        <span className="flex flex-wrap gap-x-3 text-xs text-ink-muted">
          {identity.emailAtLink === null ? null : (
            <span>{identity.emailAtLink}</span>
          )}
          <span>
            Linked <When at={identity.linkedAt} />
          </span>
          <span>
            Last sign-in{" "}
            {identity.lastLoginAt === null ? (
              <span className="text-ink-muted">Not yet</span>
            ) : (
              <When at={identity.lastLoginAt} />
            )}
          </span>
        </span>
        {unlink.allowed ? null : (
          <span id={reasonId} className="text-xs text-ink-muted">
            {unlink.reason}
          </span>
        )}
      </div>
      <UnlinkIdentity
        identity={identity}
        blockedBy={unlink.allowed ? undefined : reasonId}
      />
    </li>
  );
}

function LinkProvider({ provider }: { provider: SsoProviderSummary }) {
  const link = useMutation({
    mutationFn: async () => {
      const { authorizationUrl } = await api.request(linkIdentityRoute, {
        params: { slug: provider.slug },
      });
      window.location.assign(authorizationUrl);
    },
  });
  return (
    <div className="grid justify-items-end gap-1">
      <Button
        aria-label={`Link ${provider.displayName}`}
        disabled={link.isPending || link.isSuccess}
        onClick={() => link.mutate()}
      >
        Link
      </Button>
      <ErrorAlert error={link.error} />
    </div>
  );
}

function UnlinkIdentity({
  identity,
  blockedBy,
}: {
  identity: LinkedIdentity;
  blockedBy: string | undefined;
}) {
  const [confirming, setConfirming] = useState(false);
  const name = identity.provider.displayName;
  const unlink = useInvalidatingWrite([linkedIdentitiesQuery.queryKey], () =>
    api.request(unlinkIdentityRoute, { params: { id: identity.id } }),
  );
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) unlink.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          aria-label={`Unlink ${name}`}
          disabled={blockedBy !== undefined}
          aria-describedby={blockedBy}
        >
          Unlink
        </Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent
          title={`Unlink ${name}`}
          description={`You will no longer sign in with ${identity.emailAtLink ?? "this identity"} at ${name}.`}
        >
          <div className="grid gap-4">
            <ErrorAlert error={unlink.error} />
            <Button
              variant="primary"
              disabled={unlink.isPending}
              onClick={() =>
                unlink.mutate(undefined, {
                  onSuccess: () => setConfirming(false),
                })
              }
            >
              Unlink
            </Button>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
