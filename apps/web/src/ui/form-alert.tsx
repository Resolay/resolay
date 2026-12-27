import type { ReactNode } from "react";
import { problemMessage } from "../problem-message.ts";

export function FormAlert({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-danger/30 bg-danger-surface px-3 py-2 text-[13px] text-danger"
    >
      {children}
    </div>
  );
}

const draftWarning =
  "This text is not saved in this browser. It goes away when you close the page.";

export function DraftWarning({ saved }: { saved: boolean }) {
  return saved ? null : <FormAlert>{draftWarning}</FormAlert>;
}

export function ErrorAlert({ error }: { error: Error | null }) {
  return error === null ? null : <FormAlert>{problemMessage(error)}</FormAlert>;
}
