import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  checkTheSession,
  instanceQuery,
  meQuery,
  sessionEndQuery,
} from "../api.ts";
import {
  confirmedPerson,
  currentSession,
  onSessionChange,
  sessionEnded,
  signedInAgainInEveryTab,
  startOverInEveryTab,
} from "../session-tabs.ts";
import {
  focusPageHeading,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { Banner } from "../ui/offline-banner.tsx";
import { shownTime } from "../ui/when.tsx";
import { SignInForms } from "./sign-in.tsx";

const shownBeforeTheEndMs = 3 * 24 * 60 * 60 * 1000;

export function SignInAgain() {
  const ended = useSyncExternalStore(onSessionChange, sessionEnded);
  return ended ? <SignInAgainDialog /> : null;
}

export function SessionEndBanner() {
  const queryClient = useQueryClient();
  const { data: endsAt, dataUpdatedAt } = useQuery(sessionEndQuery);
  useEffect(
    () =>
      onSessionChange(() => {
        if (sessionEnded()) return;
        void queryClient.invalidateQueries({
          queryKey: sessionEndQuery.queryKey,
        });
      }),
    [queryClient],
  );
  return (
    <div role="status">
      {endsAt != null &&
      dataUpdatedAt >= Date.parse(endsAt) - shownBeforeTheEndMs ? (
        <SessionEndLine endsAt={endsAt} />
      ) : null}
    </div>
  );
}

function SessionEndLine({ endsAt }: { endsAt: string }) {
  const { data: instance } = useQuery(instanceQuery);
  const ended = useSyncExternalStore(onSessionChange, sessionEnded);
  const session = useSyncExternalStore(onSessionChange, currentSession);
  const [askedIn, setAskedIn] = useState<typeof session | null>(null);
  const signInNow = useRef<HTMLButtonElement>(null);
  useLayoutEffect(
    () => () => {
      if (document.activeElement === signInNow.current) focusPageHeading();
    },
    [],
  );
  return (
    <>
      <Banner>
        You will be signed out on {shownTime(endsAt)}.
        {instance?.passwordSignIn || instance?.ssoProviders.length ? (
          <>
            {" "}
            <button
              ref={signInNow}
              type="button"
              className="font-medium text-ink underline"
              onClick={() => setAskedIn(session)}
            >
              Sign in again now
            </button>
          </>
        ) : null}
      </Banner>
      {askedIn === session && !ended ? (
        <SignInAgainDialog onClose={() => setAskedIn(null)} />
      ) : null}
    </>
  );
}

function SignInAgainDialog({ onClose }: { onClose?: () => void }) {
  const {
    data: instance,
    isFetched,
    refetch,
  } = useQuery({ ...instanceQuery, refetchOnMount: "always" });
  const hasProvider =
    instance !== undefined && instance.ssoProviders.length > 0;
  const email = useQueryClient().getQueryData(meQuery.queryKey)?.email;
  const [focusedBefore] = useState(() => document.activeElement);

  useEffect(() => {
    const listening = new AbortController();
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      if (await checkTheSession().catch(() => false)) signedInAgainInEveryTab();
    };
    for (const type of ["focus", "visibilitychange"])
      window.addEventListener(type, check, { signal: listening.signal });
    return () => listening.abort();
  }, []);

  return (
    <Dialog open {...(onClose && { onOpenChange: onClose })}>
      <DialogContent
        title="Sign in again"
        description={`${onClose ? "" : "Your session ended. "}This page keeps what you typed and goes on when you sign in as the same person.${hasProvider ? " Single sign-on opens in a new tab, so come back to this one afterwards." : ""}`}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          whenNothingHasFocus(() => {
            if (focusedBefore instanceof HTMLElement) focusedBefore.focus();
            if (document.activeElement === document.body) focusPageHeading();
          });
        }}
      >
        {hasProvider || instance?.passwordSignIn ? (
          <SignInForms
            instance={instance}
            email={email}
            inNewTab
            onSignedIn={({ id }) =>
              id === confirmedPerson()
                ? signedInAgainInEveryTab()
                : startOverInEveryTab()
            }
          />
        ) : isFetched ? (
          <div role="alert" className="grid gap-4">
            <p>There is no way to sign in right now.</p>
            <Button onClick={() => refetch()}>Try again</Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
