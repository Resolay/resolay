import type { ReactNode } from "react";
import { KeystoneMark } from "./keystone-mark.tsx";

export function AuthCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="flex min-h-dvh flex-col items-center px-4 py-8 sm:py-12">
      <div className="my-auto w-full max-w-md rounded-lg border border-line bg-surface">
        <header className="flex items-center gap-3 border-b border-line px-5 py-3 sm:px-6">
          <KeystoneMark className="size-8 shrink-0" />
          <span className="font-semibold">Resolay</span>
          <span className="ml-auto min-w-0 text-right font-mono text-xs wrap-anywhere text-ink-muted">
            {window.location.host}
          </span>
        </header>
        <div className="p-5 wrap-anywhere sm:p-6">
          <h1 className="text-[22px] font-semibold tracking-tight break-words">
            {title}
          </h1>
          {description === undefined ? null : (
            <p className="mt-1 text-ink-muted">{description}</p>
          )}
          <div className="mt-6 grid gap-6">{children}</div>
        </div>
      </div>
    </main>
  );
}
