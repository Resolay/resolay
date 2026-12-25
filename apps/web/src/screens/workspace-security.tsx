import {
  type AuthPolicyState,
  type ClaimMapping,
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  EmailTrust,
  type IdentityProvider,
  type IdentityProviderPreset,
  type JitProvisioning,
  type OidcIdentityProvider,
  type OidcIdentityProviderPreset,
  updateAuthPolicyRoute,
  updateIdentityProviderRoute,
} from "@resolay/schema";
import {
  type QueryClient,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Fragment, useId, useRef, useState } from "react";
import {
  api,
  authPolicyQuery,
  identityProviderPresetsQuery,
  identityProvidersQuery,
  instanceQuery,
  linkedIdentitiesQuery,
  meQuery,
  workspaceQuery,
} from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import {
  type CreateProviderBody,
  createBodyOf,
  type ProviderSettingsInputs,
  redirectUriOf,
  type UpdateProviderBody,
  updateBodyOf,
} from "../identity-providers.ts";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { NotFound } from "./not-found.tsx";

export async function loadWorkspaceSecurity(
  queryClient: QueryClient,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.workspaceRole !== "owner") return;
  await Promise.all([
    queryClient.ensureQueryData(identityProvidersQuery),
    queryClient.ensureQueryData(identityProviderPresetsQuery),
    queryClient.fetchQuery({ ...authPolicyQuery, staleTime: 0 }),
  ]);
}

export function WorkspaceSecurityScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.workspaceRole === "owner" ? <IdentityProviders /> : <NotFound />;
}

function IdentityProviders() {
  const { data: providers } = useSuspenseQuery(identityProvidersQuery);
  const { data: presets } = useSuspenseQuery(identityProviderPresetsQuery);
  const [adding, setAdding] = useState(false);
  const formPresets = presets.filter((preset) => preset.protocol === "oidc");
  const [firstPreset] = formPresets;
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Security</h1>
      </header>
      <LoginMethods />
      <Section title="Connected identity providers">
        {providers.length === 0 ? (
          <p className="text-[13px] text-ink-muted">No identity providers.</p>
        ) : (
          providers.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              presets={presets}
            />
          ))
        )}
        {firstPreset === undefined ? null : adding ? (
          <NewProviderForm
            presets={formPresets}
            firstPreset={firstPreset}
            onClose={() => setAdding(false)}
          />
        ) : (
          <div>
            <Button variant="primary" onClick={() => setAdding(true)}>
              Add identity provider
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}

const passwordSignInHint =
  "Admins and members may sign in with a password. While it is off, everyone signs in through an identity provider.";

const passwordSignInNeedsProvider =
  "Enable an identity provider before turning password sign-in off.";

const passwordSignInNeedsLinkedOwner =
  "Link a workspace owner's account to an enabled identity provider before turning password sign-in off.";

const shownPasswordSignIn = [
  authPolicyQuery.queryKey,
  workspaceQuery.queryKey,
  instanceQuery.queryKey,
];

function LoginMethods() {
  const { data: instance, refetch: readInstance } =
    useSuspenseQuery(instanceQuery);
  const { data: policy } = useSuspenseQuery(authPolicyQuery);
  const update = useInvalidatingWrite(
    shownPasswordSignIn,
    (passwordSignIn: boolean) =>
      api.request(updateAuthPolicyRoute, { body: { passwordSignIn } }),
  );
  const [chosen, choose] = useState<boolean | null>(null);
  const [confirming, setConfirming] = useState(false);
  const shownOn = chosen ?? policy.passwordSignIn;
  const keptOnBecause =
    !policy.passwordSignIn || policy.canTurnOffPasswordSignIn
      ? null
      : instance.ssoProviders.length === 0
        ? passwordSignInNeedsProvider
        : passwordSignInNeedsLinkedOwner;
  const locked = keptOnBecause !== null || chosen !== null;
  const control = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const set = (on: boolean) => {
    choose(on);
    update.mutate(on, { onSettled: () => choose(null) });
  };
  return (
    <Section title="Login methods">
      <div className="grid gap-1">
        <label className="flex items-center gap-2 text-[13px] font-medium">
          <input
            ref={control}
            type="checkbox"
            role="switch"
            className="aria-disabled:opacity-50"
            aria-checked={shownOn}
            checked={shownOn}
            aria-disabled={locked}
            onChange={(event) => {
              if (locked) return;
              if (event.currentTarget.checked) return set(true);
              void readInstance();
              setConfirming(true);
            }}
            aria-describedby={hintId}
          />
          Password sign-in
        </label>
        <p id={hintId} className="text-xs text-ink-muted">
          {keptOnBecause ?? passwordSignInHint}
        </p>
      </div>
      <ErrorAlert error={update.error} />
      <Dialog open={confirming} onOpenChange={setConfirming}>
        {confirming ? (
          <TurnOffPasswordSignIn
            keptOnBecause={keptOnBecause}
            onConfirm={() => {
              setConfirming(false);
              set(false);
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              control.current?.focus();
            }}
          />
        ) : null}
      </Dialog>
    </Section>
  );
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function whatEnds(ended: AuthPolicyState["passwordSessions"]): string {
  const { sessions, people, includesYours } = ended;
  if (sessions === 0)
    return "No session ends, because none was opened with a password.";
  const which = "opened with a password or does not record how it was opened";
  return sessions === 1 && includesYours
    ? `This signs you out at once. Yours is the only session that was ${which}.`
    : `This signs out ${counted(sessions, "session", "sessions")} of ${counted(people, "person", "people")} at once${includesYours ? ", yours included" : ""}: every session that was ${which}.`;
}

function TurnOffPasswordSignIn({
  keptOnBecause,
  onConfirm,
  onCloseAutoFocus,
}: {
  keptOnBecause: string | null;
  onConfirm: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: providers } = useSuspenseQuery(identityProvidersQuery);
  const identities = useQuery(linkedIdentitiesQuery);
  const policy = useSuspenseQuery({
    ...authPolicyQuery,
    refetchOnMount: "always",
  });
  const { sessions, includesYours } = policy.data.passwordSessions;
  const reading = policy.isFetching || identities.isPending;
  const failed = !reading && policy.isError;
  const asks = !reading && !failed && keptOnBecause === null;
  const canReturn = identities.data?.some(({ provider }) =>
    providers.some(({ id, enabled }) => enabled && id === provider.id),
  );
  const description = reading
    ? "Reading which sessions end…"
    : failed
      ? "Which sessions end could not be read."
      : (keptOnBecause ?? whatEnds(policy.data.passwordSessions));
  return (
    <DialogContent
      title="Turn off password sign-in?"
      description={description}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <p role="status" className="sr-only">
        {description}
      </p>
      <div className="grid gap-4 text-[13px]">
        <ErrorAlert error={failed ? policy.error : null} />
        {asks && includesYours && (me.breakGlass || identities.data) ? (
          <p>
            {canReturn
              ? "Afterwards, sign in again through your identity provider."
              : me.breakGlass
                ? "Afterwards, you come back only with a sign-in link from the server's shell, because your account never signs in through an identity provider."
                : "Afterwards, you come back only with a sign-in link from the server's shell, because your account has no identity at an enabled identity provider. Link one first to sign in through it."}
          </p>
        ) : null}
        <p>
          API keys and connected apps keep working. To end those of one person
          as well, run{" "}
          <code className="font-mono text-xs">
            resolay-server admin reset-password
          </code>{" "}
          for their account.
        </p>
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost">Cancel</Button>
          </DialogClose>
          {failed ? (
            <Button onClick={() => void policy.refetch()}>Try again</Button>
          ) : reading || asks ? (
            <Button variant="primary" disabled={reading} onClick={onConfirm}>
              {sessions === 0
                ? "Turn off password sign-in"
                : "Turn off and end sessions"}
            </Button>
          ) : null}
        </div>
      </div>
    </DialogContent>
  );
}

const shownProviders = [
  identityProvidersQuery.queryKey,
  instanceQuery.queryKey,
  authPolicyQuery.queryKey,
];

function settingsInputsOf(form: FormData): ProviderSettingsInputs {
  return {
    displayName: textOf(form, "displayName"),
    enabled: form.has("enabled"),
    emailTrust: EmailTrust.parse(textOf(form, "emailTrust")),
    jit: form.has("jit"),
    allowedDomains: textOf(form, "allowedDomains"),
    scopes: textOf(form, "scopes"),
    claims: {
      email: textOf(form, "claims.email"),
      emailVerified: textOf(form, "claims.emailVerified"),
      name: textOf(form, "claims.name"),
      username: textOf(form, "claims.username"),
      groups: textOf(form, "claims.groups"),
    },
  };
}

function NewProviderForm({
  presets,
  firstPreset,
  onClose,
}: {
  presets: OidcIdentityProviderPreset[];
  firstPreset: OidcIdentityProviderPreset;
  onClose: () => void;
}) {
  const [preset, setPreset] = useState(firstPreset);
  const [slug, setSlug] = useState("");
  const create = useInvalidatingWrite(
    shownProviders,
    (body: CreateProviderBody) =>
      api.request(createIdentityProviderRoute, { body }),
  );
  const errors = fieldErrors(create.error);
  return (
    <form
      aria-label="New identity provider"
      className="grid gap-4 rounded-xl border border-line p-5"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const fields = Object.fromEntries(
          preset.fields.map(({ name }) => [
            name,
            textOf(form, `fields.${name}`),
          ]),
        );
        create.mutate(
          createBodyOf(preset, { ...settingsInputsOf(form), slug, fields }),
          { onSuccess: onClose },
        );
      }}
    >
      <h3 className="text-[15px] font-semibold">New identity provider</h3>
      <div className="grid gap-1.5">
        <SelectField
          label="Provider"
          value={preset.id}
          onChange={(event) => {
            const chosen = presets.find(
              ({ id }) => id === event.currentTarget.value,
            );
            if (chosen !== undefined) setPreset(chosen);
          }}
        >
          {presets.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </SelectField>
        <p className="text-xs text-ink-muted">{preset.notes}</p>
      </div>
      <TextField
        label="Slug"
        name="slug"
        required
        autoComplete="off"
        spellCheck={false}
        value={slug}
        onChange={(event) => setSlug(event.currentTarget.value)}
        error={errors.get("/slug")}
      />
      <TextField
        label="Display name"
        name="displayName"
        required
        error={errors.get("/displayName")}
      />
      <RedirectUri
        value={redirectUriOf(window.location.origin, slug)}
        hint="Register this URL as the redirect URI at the provider."
      />
      <Fragment key={preset.id}>
        {preset.fields.map((field) => (
          <TextField
            key={field.name}
            label={field.label}
            name={`fields.${field.name}`}
            hint={field.help}
            required={field.required}
            spellCheck={false}
            type={field.secret ? "password" : "text"}
            autoComplete={field.secret ? "new-password" : "off"}
            error={errorAt(errors, `/fields/${field.name}`)}
          />
        ))}
        <SettingsFields
          defaults={{
            enabled: true,
            emailTrust: preset.defaults.emailTrust,
            jit: { enabled: false, allowedDomains: [] },
            scopes: preset.defaults.scopes,
            claims: preset.defaults.claims,
          }}
          errors={errors}
          configPointer=""
        />
      </Fragment>
      {errors.size === 0 ? <ErrorAlert error={create.error} /> : null}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Add identity provider
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ProviderCard({
  provider,
  presets,
}: {
  provider: IdentityProvider;
  presets: IdentityProviderPreset[];
}) {
  const [editing, setEditing] = useState(false);
  const presetLabel =
    presets.find(({ id }) => id === provider.preset)?.label ?? provider.preset;
  return (
    <section
      aria-label={provider.displayName}
      className="grid gap-4 rounded-xl border border-line p-5"
    >
      <header className="flex flex-wrap items-start gap-3">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <h3 className="text-[15px] font-semibold">
            {provider.displayName}{" "}
            <span className="font-mono text-xs font-normal text-ink-muted">
              {provider.slug}
            </span>
          </h3>
          <p className="text-[13px] text-ink-muted">
            {presetLabel} · {provider.enabled ? "Enabled" : "Disabled"}
          </p>
        </div>
        {editing || provider.protocol === "saml" ? null : (
          <Button onClick={() => setEditing(true)}>Edit configuration</Button>
        )}
        <DeleteProvider provider={provider} />
      </header>
      {provider.protocol === "saml" ? (
        <>
          <RedirectUri
            label="ACS URL"
            copyLabel="Copy ACS URL"
            value={provider.acsUrl}
          />
          <RedirectUri
            label="SP entity ID"
            copyLabel="Copy SP entity ID"
            value={provider.config.spEntityId}
          />
          <RedirectUri
            label="Metadata URL"
            copyLabel="Copy metadata URL"
            value={provider.metadataUrl}
          />
        </>
      ) : (
        <>
          <RedirectUri value={provider.redirectUri} />
          {editing ? (
            <EditProviderForm
              provider={provider}
              onClose={() => setEditing(false)}
            />
          ) : null}
        </>
      )}
    </section>
  );
}

function EditProviderForm({
  provider,
  onClose,
}: {
  provider: OidcIdentityProvider;
  onClose: () => void;
}) {
  const [replacingSecret, setReplacingSecret] = useState(false);
  const update = useInvalidatingWrite(
    shownProviders,
    (body: UpdateProviderBody) =>
      api.request(updateIdentityProviderRoute, {
        params: { id: provider.id },
        body,
      }),
  );
  const errors = fieldErrors(update.error);
  return (
    <form
      aria-label="Edit configuration"
      className="grid gap-4 border-line border-t pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        update.mutate(
          updateBodyOf(provider, {
            ...settingsInputsOf(form),
            issuer: textOf(form, "issuer"),
            clientId: textOf(form, "clientId"),
            newClientSecret: textOf(form, "newClientSecret"),
          }),
          { onSuccess: onClose },
        );
      }}
    >
      <TextField
        label="Display name"
        name="displayName"
        required
        defaultValue={provider.displayName}
        error={errors.get("/displayName")}
      />
      <TextField
        label="Issuer URL"
        name="issuer"
        required
        spellCheck={false}
        defaultValue={provider.config.issuer}
        error={errors.get("/config/issuer")}
      />
      <TextField
        label="Client ID"
        name="clientId"
        required
        autoComplete="off"
        spellCheck={false}
        defaultValue={provider.config.clientId}
        error={errors.get("/config/clientId")}
      />
      {replacingSecret ? (
        <TextField
          label="New client secret"
          name="newClientSecret"
          type="password"
          autoComplete="new-password"
          hint="Stored encrypted. Resolay never shows it again. Leave it empty to keep the current secret."
          error={errors.get("/config/clientSecret")}
        />
      ) : (
        <div className="grid gap-1.5">
          <span className="text-[13px] font-medium">Client secret</span>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-[13px] text-ink-muted">
              Stored encrypted and never shown.
            </p>
            <Button onClick={() => setReplacingSecret(true)}>
              Replace secret
            </Button>
          </div>
        </div>
      )}
      <SettingsFields
        defaults={{
          enabled: provider.enabled,
          emailTrust: provider.emailTrust,
          jit: provider.jit,
          scopes: provider.config.scopes,
          claims: provider.config.claims,
        }}
        errors={errors}
        configPointer="/config"
      />
      {errors.size === 0 ? <ErrorAlert error={update.error} /> : null}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={update.isPending}>
          Save
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function DeleteProvider({ provider }: { provider: IdentityProvider }) {
  const [confirming, setConfirming] = useState(false);
  const remove = useInvalidatingWrite(shownProviders, () =>
    api.request(deleteIdentityProviderRoute, { params: { id: provider.id } }),
  );
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) remove.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost">Delete</Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent
          title="Delete identity provider"
          description={`${provider.displayName} is removed, and every identity linked to it.`}
        >
          <div className="grid gap-4">
            <ErrorAlert error={remove.error} />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={remove.isPending}
                onClick={() =>
                  remove.mutate(undefined, {
                    onSuccess: () => setConfirming(false),
                  })
                }
              >
                Delete
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function RedirectUri({
  value,
  hint,
  label = "Redirect URI",
  copyLabel = "Copy redirect URI",
}: {
  value: string | null;
  hint?: string;
  label?: string;
  copyLabel?: string;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          readOnly
          value={value ?? ""}
          placeholder="Enter a valid slug to see the redirect URI."
          aria-describedby={hint === undefined ? undefined : hintId}
          className="h-9 min-w-0 flex-1 rounded-md border border-field-boundary bg-hover/60 px-2.5 font-mono text-xs text-ink placeholder:font-sans placeholder:text-ink-muted"
        />
        {value === null ? null : <CopyButton label={copyLabel} value={value} />}
      </div>
      {hint === undefined ? null : (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

const emailTrustOptions: { value: EmailTrust; label: string }[] = [
  { value: "claim", label: "Trust the verified-email claim" },
  { value: "always", label: "Trust every email" },
  { value: "never", label: "Trust no email" },
];

const claimFields: { name: keyof ClaimMapping; label: string }[] = [
  { name: "email", label: "Email claim" },
  { name: "emailVerified", label: "Email verified claim" },
  { name: "name", label: "Name claim" },
  { name: "username", label: "Username claim" },
  { name: "groups", label: "Groups claim" },
];

function SettingsFields({
  defaults,
  errors,
  configPointer,
}: {
  defaults: {
    enabled: boolean;
    emailTrust: EmailTrust;
    jit: JitProvisioning;
    scopes: readonly string[];
    claims: ClaimMapping;
  };
  errors: ReadonlyMap<string, string>;
  configPointer: "" | "/config";
}) {
  const advancedError =
    errorAt(errors, `${configPointer}/scopes`) ??
    errorAt(errors, `${configPointer}/claims`);
  return (
    <>
      <CheckboxField
        label="Enabled"
        name="enabled"
        defaultChecked={defaults.enabled}
      />
      <SelectField
        label="Email trust"
        name="emailTrust"
        defaultValue={defaults.emailTrust}
        error={errors.get("/emailTrust")}
      >
        {emailTrustOptions.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </SelectField>
      <CheckboxField
        label="Just-in-time provisioning"
        name="jit"
        defaultChecked={defaults.jit.enabled}
        hint="Create a member account on first sign-in for a person with no account and no invite."
      />
      <TextField
        label="Allowed email domains"
        name="allowedDomains"
        spellCheck={false}
        defaultValue={defaults.jit.allowedDomains.join(", ")}
        hint="Email domains that may create accounts. A listed domain admits only a trusted email. Empty admits every email, trusted or not."
        error={errorAt(errors, "/jit/allowedDomains")}
      />
      <details open={advancedError !== undefined || undefined}>
        <summary className="cursor-pointer text-[13px] font-medium">
          Advanced
        </summary>
        <div className="mt-3 grid gap-3">
          <TextField
            label="Scopes"
            name="scopes"
            spellCheck={false}
            defaultValue={defaults.scopes.join(" ")}
            hint="Separate scopes with spaces."
            error={errorAt(errors, `${configPointer}/scopes`)}
          />
          {claimFields.map(({ name, label }) => (
            <TextField
              key={name}
              label={label}
              name={`claims.${name}`}
              spellCheck={false}
              defaultValue={defaults.claims[name] ?? ""}
              error={errorAt(errors, `${configPointer}/claims/${name}`)}
            />
          ))}
        </div>
      </details>
    </>
  );
}

function CheckboxField({
  label,
  name,
  defaultChecked,
  hint,
}: {
  label: string;
  name: string;
  defaultChecked: boolean;
  hint?: string;
}) {
  const hintId = useId();
  return (
    <div className="grid gap-1">
      <label className="flex items-center gap-2 text-[13px] font-medium">
        <input
          type="checkbox"
          name={name}
          defaultChecked={defaultChecked}
          aria-describedby={hint === undefined ? undefined : hintId}
        />
        {label}
      </label>
      {hint === undefined ? null : (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      )}
    </div>
  );
}
