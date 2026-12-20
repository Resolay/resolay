import type { ReactNode } from "react";

export function PageHeader({
  title,
  prefix,
  details,
  actions,
}: {
  title: string;
  prefix?: ReactNode;
  details?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex min-h-8 flex-wrap items-center gap-2 px-2 md:flex-nowrap">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        {prefix}
        <h1 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
          {title}
        </h1>
        {details}
      </div>
      {actions === undefined ? null : (
        <div className="ml-auto flex flex-wrap justify-end gap-2 md:shrink-0">
          {actions}
        </div>
      )}
    </header>
  );
}
