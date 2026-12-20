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
    <main className="grid min-h-dvh place-items-center px-4 py-12">
      <div className="w-full max-w-sm">
        <KeystoneMark className="size-8" label="Resolay" />
        <h1 className="mt-6 text-lg font-semibold tracking-tight break-words">
          {title}
        </h1>
        {description === undefined ? null : (
          <p className="mt-1 text-ink-muted">{description}</p>
        )}
        <div className="mt-6 grid gap-6">{children}</div>
      </div>
    </main>
  );
}
