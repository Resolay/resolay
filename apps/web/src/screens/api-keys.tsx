import {
  type CreatePersonalAccessToken,
  createTokenRoute,
  type PersonalAccessToken,
  revokeTokenRoute,
  scopesHeldBy,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, meQuery, personalApiKeysQuery } from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import {
  type Access,
  createKeyBody,
  defaultExpiry,
  expiryChoices,
  scopeLabels,
} from "../personal-api-keys.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmRevoke } from "../ui/confirm-revoke.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { KeyActionCell, KeyCell, KeyRow, KeyTable } from "../ui/key-table.tsx";
import { TextField } from "../ui/text-field.tsx";
import { When } from "../ui/when.tsx";

export function loadApiKeys(queryClient: QueryClient) {
  return queryClient.ensureQueryData(personalApiKeysQuery);
}

export function ApiKeysScreen() {
  return (
    <section
      aria-label="API keys"
      className="mx-auto grid max-w-3xl gap-3 px-6 py-8"
    >
      <header>
        <h1 className="text-xl font-semibold tracking-tight">API keys</h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Create API keys for your account with specific permissions.
        </p>
      </header>
      <NewKey />
      <Keys />
    </section>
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
                className="m-0 size-6 shrink-0"
              />
              Full access
            </label>
            <p id={fullAccessHint} className="pl-8 text-xs text-ink-muted">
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
              className="m-0 size-6 shrink-0"
            />
            Only selected permissions
          </label>
          <div className="grid gap-1.5 pl-8">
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

function Keys() {
  const { data: keys } = useSuspenseQuery(personalApiKeysQuery);
  if (keys.length === 0) {
    return <p className="text-[13px] text-ink-muted">No API keys.</p>;
  }
  return (
    <KeyTable
      columns={[
        "Name",
        "Prefix",
        "Permissions",
        "Created",
        "Expires",
        "Last used",
      ]}
    >
      {keys.map((apiKey) => (
        <KeyRow key={apiKey.id}>
          <KeyCell column="Name" wrap="anywhere" className="font-medium">
            {apiKey.name}
          </KeyCell>
          <KeyCell column="Prefix">
            <code className="font-mono text-xs text-ink-muted">
              {apiKey.prefix}…
            </code>
          </KeyCell>
          <KeyCell column="Permissions" className="text-ink-muted">
            {apiKey.scopes.map((scope) => scopeLabels[scope]).join(", ")}
          </KeyCell>
          <KeyCell column="Created">
            <When at={apiKey.createdAt} />
          </KeyCell>
          <KeyCell column="Expires">
            {apiKey.expiresAt === null ? (
              <span className="text-xs text-ink-muted">Never</span>
            ) : (
              <When at={apiKey.expiresAt} />
            )}
          </KeyCell>
          <KeyCell column="Last used">
            {apiKey.lastUsedAt === null ? (
              <span className="text-xs text-ink-muted">Not yet</span>
            ) : (
              <When at={apiKey.lastUsedAt} />
            )}
          </KeyCell>
          <KeyActionCell>
            <RevokeKey apiKey={apiKey} />
          </KeyActionCell>
        </KeyRow>
      ))}
    </KeyTable>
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
    <ConfirmRevoke
      confirming={confirming}
      setConfirming={setConfirming}
      revoke={revoke}
      onRevoke={() => revoke.mutate()}
      action="Revoke"
      actionLabel={`Revoke ${apiKey.name}`}
      title="Revoke API key"
      description={`${apiKey.name} stops working at once.`}
    />
  );
}
