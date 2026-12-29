import type { ReactNode } from "react";

export function EmptyState({
  title,
  heading = false,
  children,
  action,
}: {
  title: string;
  heading?: boolean;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const Title = heading ? "h1" : "p";
  return (
    <div className="mt-24 flex flex-col items-center gap-3 text-center">
      <div className="wrap-anywhere">
        <Title className="font-medium">{title}</Title>
        {children && <p className="mt-1 text-ink-muted">{children}</p>}
      </div>
      {action}
    </div>
  );
}
