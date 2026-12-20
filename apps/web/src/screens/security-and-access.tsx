import {
  accessOf,
  type CreatePersonalAccessToken,
  createTokenRoute,
  disableTotpRoute,
  type IdentityLinkResult,
  type LinkedIdentity,
  linkIdentityRoute,
  type OAuthGrant,
  type PersonalAccessToken,
  regenerateRecoveryCodesRoute,
  revokeOAuthGrantRoute,
  revokeTokenRoute,
  type SsoProviderSummary,
  scopesHeldBy,
  unlinkIdentityRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type ComponentType,
  type MouseEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  api,
  hasPasswordQuery,
  instanceQuery,
  linkedIdentitiesQuery,
  meQuery,
  oauthGrantsQuery,
  personalApiKeysQuery,
  totpQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { accessChoices } from "../oauth-access.ts";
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
import {
  type Enrollment,
  recoveryCodesLeft,
  refusalOf,
  statusAfter,
} from "../two-factor.ts";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { KeyActionCell, KeyCell, KeyRow, KeyTable } from "../ui/key-table.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import {
  CodeForm,
  EnrollmentFlow,
  type Heading,
  RecoveryCodes,
  recoveryCodesHeading,
  TwoFactorNotice,
  useTotpWrite,
  useTwoFactorHold,
} from "../ui/two-factor.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { shownTime, When } from "../ui/when.tsx";

export type LinkResultSearch = { link?: string; result?: IdentityLinkResult };

export function loadSecurityAndAccess(queryClient: QueryClient) {
  return Promise.all([
    queryClient.ensureQueryData(personalApiKeysQuery),
    queryClient.ensureQueryData(instanceQuery),
    queryClient.ensureQueryData(hasPasswordQuery),
    queryClient.ensureQueryData(linkedIdentitiesQuery),
    queryClient.ensureQueryData(totpQuery),
    queryClient.ensureQueryData(oauthGrantsQuery),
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
      <TwoFactorSection />
      <Section title="Personal API keys">
        <p className="-mt-2 text-[13px] text-ink-muted">
          Create API keys for your account with specific permissions.
        </p>
        <NewKey />
        <Keys />
      </Section>
      <AuthorizedApplications />
    </div>
  );
}

function AuthorizedApplications() {
  const { data: grants } = useSuspenseQuery(oauthGrantsQuery);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const revoked = useRef<{ id: string; index: number } | null>(null);
  useLayoutEffect(() => {
    const gone = revoked.current;
    if (gone === null || grants.some((grant) => grant.id === gone.id)) return;
    revoked.current = null;
    if (document.activeElement !== document.body) return;
    const remaining = list.current?.children;
    const next = remaining?.[gone.index] ?? remaining?.[gone.index - 1];
    (next?.querySelector("button") ?? heading.current)?.focus();
  }, [grants]);
  return (
    <Section title="Authorized applications" headingRef={heading}>
      <p className="-mt-2 text-[13px] text-ink-muted">
        MCP clients you approved to use your account.
      </p>
      {grants.length === 0 ? (
        <p className="text-[13px] text-ink-muted">
          No authorized applications.
        </p>
      ) : (
        <ul ref={list} className={rows} aria-label="Authorized applications">
          {grants.map((grant, index) => (
            <li key={grant.id} className={`${row} flex-wrap`}>
              <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
                <span className="wrap-anywhere font-medium">
                  {grant.client.name}
                </span>
                {!grant.clientAllowed && (
                  <p className="text-xs text-ink-muted">
                    A workspace admin does not allow this app now.
                  </p>
                )}
                <span className="flex flex-wrap gap-x-3 text-xs text-ink-muted">
                  <span className="break-all">
                    {grant.client.host ?? "registered"}
                  </span>
                  <code className="font-mono">{grant.resource}</code>
                  <span>{accessChoices[accessOf(grant.scopes)].label}</span>
                  <span>
                    Authorized <When at={grant.createdAt} />
                  </span>
                  <span>
                    Last used{" "}
                    {grant.lastUsedAt === null ? (
                      <span className="text-ink-muted">Not yet</span>
                    ) : (
                      <When at={grant.lastUsedAt} />
                    )}
                  </span>
                </span>
              </div>
              <RevokeGrant
                grant={grant}
                onRevoked={() => {
                  revoked.current = { id: grant.id, index };
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function RevokeGrant({
  grant,
  onRevoked,
}: {
  grant: OAuthGrant;
  onRevoked: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const name = grant.client.name;
  const authorized = shownTime(grant.createdAt);
  const revoke = useMutation({
    mutationFn: () =>
      api
        .request(revokeOAuthGrantRoute, { params: { id: grant.id } })
        .catch((error: unknown) => {
          if (!isProblem(error, "not-found")) throw error;
        }),
    onSuccess: () => {
      onRevoked();
      queryClient.setQueryData(oauthGrantsQuery.queryKey, (listed) =>
        listed?.filter(({ id }) => id !== grant.id),
      );
      return queryClient.invalidateQueries({
        queryKey: oauthGrantsQuery.queryKey,
        exact: true,
      });
    },
  });
  return (
    <ConfirmRevoke
      confirming={confirming}
      setConfirming={setConfirming}
      revoke={revoke}
      onRevoke={() => revoke.mutate()}
      action="Revoke access"
      actionLabel={`Revoke access for ${name} on ${grant.resource}, authorized ${authorized}`}
      title="Revoke access"
      description={`${name} loses its connection to ${grant.resource} at once, and its tokens stop working. You authorized this connection on ${authorized}.`}
    />
  );
}

function ConfirmRevoke({
  confirming,
  setConfirming,
  revoke,
  onRevoke,
  action,
  actionLabel,
  title,
  description,
}: {
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  revoke: { error: Error | null; isPending: boolean; reset: () => void };
  onRevoke: () => void;
  action: string;
  actionLabel: string;
  title: string;
  description: string;
}) {
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) revoke.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" aria-label={actionLabel}>
          {action}
        </Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent title={title} description={description}>
          <div className="grid gap-4">
            <ErrorAlert error={revoke.error} />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={revoke.isPending}
                onClick={onRevoke}
              >
                {action}
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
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

function TwoFactorSection() {
  const { data: hasPassword } = useSuspenseQuery(hasPasswordQuery);
  if (!hasPassword) return null;
  return (
    <Section title="Two-factor authentication">
      <p className="-mt-2 text-[13px] text-ink-muted">
        Add a code from an authenticator app to your password sign-in.
      </p>
      <AuthenticatorApp />
    </Section>
  );
}

type TwoFactorDialogProps = {
  onDone: () => void;
  onCloseAutoFocus: (event: Event) => void;
};

const twoFactorDialogs = {
  "turn-on": TurnOnTwoFactor,
  regenerate: RegenerateRecoveryCodes,
  "turn-off": TurnOffTwoFactor,
} satisfies Record<string, ComponentType<TwoFactorDialogProps>>;

function AuthenticatorApp() {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: totp } = useSuspenseQuery(totpQuery);
  const [opened, setOpened] = useState<keyof typeof twoFactorDialogs | null>(
    null,
  );
  const actions = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const opens =
    (dialog: keyof typeof twoFactorDialogs) =>
    (event: MouseEvent<HTMLButtonElement>) => {
      opener.current = event.currentTarget;
      setOpened(dialog);
    };
  const OpenedDialog = opened === null ? null : twoFactorDialogs[opened];
  useLayoutEffect(() => {
    if (opener.current === null || opener.current.isConnected) return;
    opener.current = null;
    if (document.activeElement === document.body) {
      actions.current?.querySelector("button")?.focus();
    }
  });
  return (
    <div className={rows}>
      <div className={`${row} flex-wrap`}>
        <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
          <span className="font-medium">Authenticator app</span>
          {totp.enabled ? (
            <>
              <span className="text-xs text-ink-muted">
                Turned on{" "}
                {totp.createdAt === null ? null : <When at={totp.createdAt} />}
              </span>
              {totp.recoveryCodesRemaining === null ? null : (
                <span className="text-xs text-ink-muted">
                  {recoveryCodesLeft(totp.recoveryCodesRemaining)}
                </span>
              )}
              {me.breakGlass ? (
                <span className="text-xs text-ink-muted">
                  The break-glass admin keeps two-factor authentication on. Only{" "}
                  <code className="font-mono">
                    resolay-server admin reset-totp
                  </code>{" "}
                  resets it.
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-xs text-ink-muted">Off</span>
          )}
        </div>
        <div ref={actions} className="flex flex-wrap gap-2">
          {totp.enabled ? (
            <>
              <Button onClick={opens("regenerate")}>
                Regenerate recovery codes
              </Button>
              {me.breakGlass ? null : (
                <Button onClick={opens("turn-off")}>Turn off</Button>
              )}
            </>
          ) : (
            <Button onClick={opens("turn-on")}>Turn on</Button>
          )}
        </div>
      </div>
      <Dialog
        open={OpenedDialog !== null}
        onOpenChange={(open) => {
          if (!open) setOpened(null);
        }}
      >
        {OpenedDialog === null ? null : (
          <OpenedDialog
            onDone={() => setOpened(null)}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const remaining = opener.current?.isConnected
                ? opener.current
                : actions.current?.querySelector("button");
              remaining?.focus();
            }}
          />
        )}
      </Dialog>
    </div>
  );
}

const turnOnHeadings: Record<Enrollment["step"], Heading> = {
  password: {
    title: "Turn on two-factor authentication",
    description: "Enter your password to continue.",
  },
  confirm: { title: "Turn on two-factor authentication" },
  "recovery-codes": recoveryCodesHeading,
  expired: { title: "Turn on two-factor authentication" },
  "already-on": { title: "Turn on two-factor authentication" },
};

function TurnOnTwoFactor({ onDone, onCloseAutoFocus }: TwoFactorDialogProps) {
  const [enrollment, setEnrollment] = useState<Enrollment>({
    step: "password",
  });
  const hold = useTwoFactorHold();
  return (
    <DialogContent
      {...turnOnHeadings[enrollment.step]}
      {...hold.dialogEvents}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <EnrollmentFlow
        enrollment={enrollment}
        hold={hold}
        onChange={setEnrollment}
        onCancel={onDone}
        onAlreadyOn={onDone}
        onDone={onDone}
      />
    </DialogContent>
  );
}

const regenerateHeading: Heading = {
  title: "Regenerate recovery codes",
  description: "Your current recovery codes stop working.",
};

function RegenerateRecoveryCodes({
  onDone,
  onCloseAutoFocus,
}: TwoFactorDialogProps) {
  const [regenerated, setRegenerated] = useState<string[]>();
  const queryClient = useQueryClient();
  const { data: totp } = useSuspenseQuery(totpQuery);
  const hold = useTwoFactorHold();
  const regenerate = useTotpWrite(
    hold,
    async (code: string) => {
      try {
        return await api.request(regenerateRecoveryCodesRoute, {
          body: { code },
        });
      } catch (error) {
        if (isProblem(error, "invalid-credentials")) {
          await queryClient.invalidateQueries({
            queryKey: totpQuery.queryKey,
            exact: true,
          });
        }
        throw error;
      }
    },
    {
      issuesRecoveryCodes: true,
      statusAfter: ({ recoveryCodes }, shown) =>
        statusAfter.regenerate(shown, recoveryCodes),
    },
  );
  const off = !totp.enabled && !regenerate.isPending;
  const heading =
    regenerated !== undefined
      ? recoveryCodesHeading
      : off
        ? { title: regenerateHeading.title }
        : regenerateHeading;
  return (
    <DialogContent
      {...heading}
      {...hold.dialogEvents}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {regenerated !== undefined ? (
        <RecoveryCodes codes={regenerated} hold={hold} onDone={onDone} />
      ) : off ? (
        <TwoFactorNotice
          message="Two-factor authentication is off."
          action="Continue"
          onAction={onDone}
        />
      ) : (
        <CodeForm
          accepts="totp"
          refusal={refusalOf("regenerate", regenerate.error)}
          pending={regenerate.isPending}
          submit="Regenerate"
          onCode={(code) =>
            regenerate.submit(code, {
              onSuccess: ({ recoveryCodes }) => {
                setRegenerated(recoveryCodes);
                regenerate.reset();
              },
            })
          }
        >
          <Button
            disabled={regenerate.isPending}
            onClick={() => hold.cancel(onDone)}
          >
            Cancel
          </Button>
        </CodeForm>
      )}
    </DialogContent>
  );
}

function TurnOffTwoFactor({ onDone, onCloseAutoFocus }: TwoFactorDialogProps) {
  const hold = useTwoFactorHold();
  const turnOff = useTotpWrite(
    hold,
    (code: string) => api.request(disableTotpRoute, { body: { code } }),
    { issuesRecoveryCodes: false, statusAfter: statusAfter.disable },
  );
  return (
    <DialogContent
      title="Turn off two-factor authentication"
      description="The second-factor requirement and your recovery codes will be removed."
      {...hold.dialogEvents}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <CodeForm
        accepts="totp-or-recovery-code"
        refusal={refusalOf("disable", turnOff.error)}
        pending={turnOff.isPending}
        submit="Turn off"
        onCode={(code) => turnOff.submit(code, { onSuccess: onDone })}
      >
        <Button
          disabled={turnOff.isPending}
          onClick={() => hold.cancel(onDone)}
        >
          Cancel
        </Button>
      </CodeForm>
    </DialogContent>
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
