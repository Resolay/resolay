import {
  type ClaimMapping,
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  EmailTrust,
  type IdentityProvider,
  type IdentityProviderPreset,
  type JitProvisioning,
  type LocalLogin,
  updateAuthPolicyRoute,
  updateIdentityProviderRoute,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Fragment, useId, useState } from "react";
import {
  api,
  authPolicyQuery,
  identityProviderPresetsQuery,
  identityProvidersQuery,
  instanceQuery,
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
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(identityProvidersQuery),
    queryClient.ensureQueryData(identityProviderPresetsQuery),
    queryClient.ensureQueryData(workspaceQuery),
    queryClient.ensureQueryData(authPolicyQuery),
  ]);
}

export function WorkspaceSecurityScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <IdentityProviders /> : <NotFound />;
}

function IdentityProviders() {
  const { data: providers } = useSuspenseQuery(identityProvidersQuery);
  const { data: presets } = useSuspenseQuery(identityProviderPresetsQuery);
  const [adding, setAdding] = useState(false);
  const [firstPreset] = presets;
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Security</h1>
      </header>
      <LoginMethods />
      <Section title="Connected identity providers">
        {providers.length === 0 ? (
          <p className="text-[13px] text-ink-faint">No identity providers.</p>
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
            presets={presets}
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

const passwordSignInChoices: {
  value: LocalLogin;
  label: string;
  hint: string;
}[] = [
  {
    value: "all",
    label: "Everyone",
    hint: "Members may sign in with a password.",
  },
  {
    value: "admins",
    label: "Admins only",
    hint: "Members sign in through an identity provider, so this needs at least one enabled. Admins use a password only during break-glass.",
  },
];

function adminPasswordRule(breakGlass: boolean, providerEnabled: boolean) {
  if (breakGlass) {
    return "Break-glass is on, so admins can sign in with a password until RESOLAY_BREAK_GLASS is off again.";
  }
  if (providerEnabled) {
    return "Admins sign in through an identity provider. They can use a password only while the server runs with RESOLAY_BREAK_GLASS=on.";
  }
  return "No identity provider is enabled, so admins sign in with a password.";
}

function LoginMethods() {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const { data: workspace } = useSuspenseQuery(workspaceQuery);
  const { data: policy } = useSuspenseQuery(authPolicyQuery);
  const queryClient = useQueryClient();
  const [chosen, choose] = useState(workspace.localLogin);
  const update = useMutation({
    mutationFn: (localLogin: LocalLogin) =>
      api.request(updateAuthPolicyRoute, { body: { localLogin } }),
    onSuccess: (saved) => {
      queryClient.setQueryData(authPolicyQuery.queryKey, saved);
      queryClient.setQueryData(
        workspaceQuery.queryKey,
        (current) => current && { ...current, localLogin: saved.localLogin },
      );
    },
    onError: () => choose(workspace.localLogin),
  });
  return (
    <Section title="Login methods">
      <fieldset className="grid gap-3">
        <legend className="mb-3 text-[13px] font-medium">
          Password sign-in
        </legend>
        {passwordSignInChoices.map(({ value, label, hint }) => (
          <label key={value} className="flex items-start gap-2">
            <input
              type="radio"
              name="localLogin"
              value={value}
              checked={chosen === value}
              onChange={() => {
                choose(value);
                update.mutate(value);
              }}
              className="mt-1"
            />
            <span className="grid gap-0.5">
              <span className="text-[13px] font-medium">{label}</span>
              <span className="text-xs text-ink-muted">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-[13px] text-ink-muted">
        {adminPasswordRule(policy.breakGlass, instance.ssoProviders.length > 0)}
      </p>
      {workspace.localLogin === "admins" &&
      instance.ssoProviders.length === 0 ? (
        <p className="text-[13px] text-danger">
          No identity provider is enabled, so members cannot sign in. Enable
          one, or choose Everyone.
        </p>
      ) : null}
      <ErrorAlert error={update.error} />
    </Section>
  );
}

const shownProviders = [
  identityProvidersQuery.queryKey,
  instanceQuery.queryKey,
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
  presets: IdentityProviderPreset[];
  firstPreset: IdentityProviderPreset;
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
            required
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
        {editing ? null : (
          <Button onClick={() => setEditing(true)}>Edit configuration</Button>
        )}
        <DeleteProvider provider={provider} />
      </header>
      <RedirectUri value={provider.redirectUri} />
      {editing ? (
        <EditProviderForm
          provider={provider}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </section>
  );
}

function EditProviderForm({
  provider,
  onClose,
}: {
  provider: IdentityProvider;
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

function RedirectUri({ value, hint }: { value: string | null; hint?: string }) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        Redirect URI
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          readOnly
          value={value ?? ""}
          placeholder="Enter a valid slug to see the redirect URI."
          aria-describedby={hint === undefined ? undefined : hintId}
          className="h-9 min-w-0 flex-1 rounded-md border border-line bg-hover/60 px-2.5 font-mono text-xs text-ink placeholder:font-sans placeholder:text-ink-faint"
        />
        {value === null ? null : (
          <CopyButton label="Copy redirect URI" value={value} />
        )}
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
