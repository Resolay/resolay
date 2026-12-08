import {
  type CreatePersonalAccessToken,
  createTokenRoute,
  type PersonalAccessToken,
  revokeTokenRoute,
  scopesHeldBy,
} from "@resolay/schema";
import {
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
import { CopyButton } from "../ui/copy-button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { When } from "../ui/when.tsx";

export function SecurityAndAccessScreen() {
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
            <label className="flex items-center gap-2 text-[13px]">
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
          <label className="flex items-center gap-2 text-[13px]">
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
                className="flex items-center gap-2 text-[13px] has-disabled:text-ink-faint"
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
    return <p className="text-[13px] text-ink-faint">No API keys.</p>;
  }
  return (
    <div className={`${rows} overflow-x-auto`}>
      <table className="w-full whitespace-nowrap text-left text-[13px]">
        <thead className="text-xs text-ink-muted">
          <tr className="border-line border-b">
            <th className={cell}>Name</th>
            <th className={cell}>Prefix</th>
            <th className={cell}>Permissions</th>
            <th className={cell}>Created</th>
            <th className={cell}>Expires</th>
            <th className={cell}>Last used</th>
            <th className={cell}>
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
              <td className={`${cell} font-medium`}>{apiKey.name}</td>
              <td className={cell}>
                <code className="font-mono text-xs text-ink-muted">
                  {apiKey.prefix}…
                </code>
              </td>
              <td className={`${cell} whitespace-normal text-ink-muted`}>
                {apiKey.scopes.map((scope) => scopeLabels[scope]).join(", ")}
              </td>
              <td className={cell}>
                <When at={apiKey.createdAt} />
              </td>
              <td className={cell}>
                {apiKey.expiresAt === null ? (
                  <span className="text-xs text-ink-faint">Never</span>
                ) : (
                  <When at={apiKey.expiresAt} />
                )}
              </td>
              <td className={cell}>
                {apiKey.lastUsedAt === null ? (
                  <span className="text-xs text-ink-faint">Not yet</span>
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
