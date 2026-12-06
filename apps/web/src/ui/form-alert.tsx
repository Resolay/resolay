import type { ReactNode } from "react";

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

export function ErrorAlert({ error }: { error: Error | null }) {
  return error === null ? null : <FormAlert>{error.message}</FormAlert>;
}
