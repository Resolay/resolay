import {
  accessOf,
  disableTotpRoute,
  type IdentityLinkResult,
  type LinkedIdentity,
  linkIdentityRoute,
  type OAuthGrant,
  regenerateRecoveryCodesRoute,
  revokeOAuthGrantRoute,
  type SsoProviderSummary,
  unlinkIdentityRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type QueryClient,
  type QueryKey,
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
  totpQuery,
} from "../api.ts";
import { accessLabels } from "../oauth-access.ts";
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
import { ConfirmRevoke } from "../ui/confirm-revoke.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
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
      <AuthorizedApplications />
    </div>
  );
}

type Listed = Pick<OAuthGrant, "id">;

export function useFocusAfterRevoke<List extends HTMLElement>(
  grants: readonly Listed[],
) {
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<List>(null);
  const revoked = useRef<{ id: string; index: number } | null>(null);
  useLayoutEffect(() => {
    const gone = revoked.current;
    if (gone === null) return;
    const at = grants.findIndex((grant) => grant.id === gone.id);
    if (at !== -1) {
      gone.index = at;
      return;
    }
    revoked.current = null;
    if (document.activeElement !== document.body) return;
    const index = Math.min(gone.index, grants.length - 1);
    const button = list.current?.children[index]?.querySelector("button");
    const next = grants[index];
    if (!button || !next) {
      heading.current?.focus();
      return;
    }
    const followed = { id: next.id, index };
    revoked.current = followed;
    button.focus();
    button.addEventListener("blur", () =>
      queueMicrotask(() => {
        if (!button.isConnected || document.activeElement === button) return;
        if (revoked.current === followed) revoked.current = null;
      }),
    );
  }, [grants]);
  return { heading, list, revoked };
}

function AuthorizedApplications() {
  const { data: grants } = useSuspenseQuery(oauthGrantsQuery);
  const { heading, list, revoked } =
    useFocusAfterRevoke<HTMLUListElement>(grants);
  return (
    <Section title="Authorized applications" headingRef={heading}>
      <p className="-mt-2 text-[13px] text-ink-muted">
        MCP clients you approved to connect to Resolay.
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
                  <span>{accessLabels[accessOf(grant.scopes)]}</span>
                  {grant.actingAs && (
                    <span className="wrap-anywhere">
                      Acts as {grant.actingAs.displayName} (@
                      {grant.actingAs.handle})
                    </span>
                  )}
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

export function dropHeldGrant(client: QueryClient, id: string) {
  client.setQueriesData<Listed[]>(
    { predicate: ({ queryKey }) => queryKey.at(-1) === "oauth-grants" },
    (listed) =>
      listed?.some((grant) => grant.id === id)
        ? listed.filter((grant) => grant.id !== id)
        : undefined,
  );
}

export function useRevokeGrant(
  { id }: Listed,
  listKey: QueryKey,
  request: () => Promise<unknown>,
  onRevoked: () => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      request().catch((error: unknown) => {
        if (!isProblem(error, "not-found")) throw error;
      }),
    onSuccess: () => {
      onRevoked();
      dropHeldGrant(queryClient, id);
      return queryClient.invalidateQueries({ queryKey: listKey, exact: true });
    },
  });
}

function RevokeGrant({
  grant,
  onRevoked,
}: {
  grant: OAuthGrant;
  onRevoked: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const name = grant.client.name;
  const authorized = shownTime(grant.createdAt);
  const as = grant.actingAs ? ` as @${grant.actingAs.handle}` : "";
  const revoke = useRevokeGrant(
    grant,
    oauthGrantsQuery.queryKey,
    () => api.request(revokeOAuthGrantRoute, { params: { id: grant.id } }),
    onRevoked,
  );
  return (
    <ConfirmRevoke
      confirming={confirming}
      setConfirming={setConfirming}
      revoke={revoke}
      onRevoke={() => revoke.mutate()}
      action="Revoke access"
      actionLabel={`Revoke access for ${name} on ${grant.resource}${as}, authorized ${authorized}`}
      title="Revoke access"
      description={`${name} loses its connection to ${grant.resource}${as} at once, and its tokens stop working. You authorized this connection on ${authorized}.`}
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
