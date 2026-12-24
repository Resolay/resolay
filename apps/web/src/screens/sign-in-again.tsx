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
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { SignInForms } from "./sign-in.tsx";

export function SignInAgain() {
  const ended = useSyncExternalStore(onSessionChange, sessionEnded);
  return ended ? <SignInAgainDialog /> : null;
}

function SignInAgainDialog() {
  const { data: instance } = useQuery(instanceQuery);
  const email = useQueryClient().getQueryData(meQuery.queryKey)?.email;
  const [focusedBefore] = useState(() => document.activeElement);

  useEffect(() => {
    const check = () => void checkTheSession().catch(() => {});
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, []);

  return (
    <Dialog open>
      <DialogContent
        title="Sign in again"
        description={`Your session ended. This page keeps what you typed and goes on when you sign in as the same person.${instance?.ssoProviders.length ? " Single sign-on opens in a new tab, so come back to this one afterwards." : ""}`}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (focusedBefore instanceof HTMLElement) focusedBefore.focus();
        }}
      >
        {instance === undefined ? null : (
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
        )}
      </DialogContent>
    </Dialog>
  );
}
