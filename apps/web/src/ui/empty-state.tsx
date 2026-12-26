import type { ReactNode } from "react";

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mt-24 flex flex-wrap items-center justify-center gap-3 text-center">
      <div className="wrap-anywhere">
        <p className="font-medium">{title}</p>
        {children && <p className="mt-1 text-ink-muted">{children}</p>}
      </div>
      {action}
    </div>
  );
}
