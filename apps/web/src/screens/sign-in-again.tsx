import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { checkTheSession, instanceQuery, meQuery } from "../api.ts";
import {
  confirmedPerson,
  onSessionChange,
  sessionEnded,
  signedInAgainInEveryTab,
  startOverInEveryTab,
} from "../session-tabs.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { SignInForms } from "./sign-in.tsx";

export function SignInAgain() {
  const ended = useSyncExternalStore(onSessionChange, sessionEnded);
  return ended ? <SignInAgainDialog /> : null;
}

function SignInAgainDialog() {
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
    <Dialog open>
      <DialogContent
        title="Sign in again"
        description={`Your session ended. This page keeps what you typed and goes on when you sign in as the same person.${hasProvider ? " Single sign-on opens in a new tab, so come back to this one afterwards." : ""}`}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (focusedBefore instanceof HTMLElement) focusedBefore.focus();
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
