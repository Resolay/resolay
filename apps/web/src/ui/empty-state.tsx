import type { ReactNode } from "react";

export function EmptyState({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="mt-24 text-center">
      <p className="font-medium">{title}</p>
      <p className="mt-1 text-ink-muted">{children}</p>
    </div>
  );
}
