import type { ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { useCommandHost } from "./command-host.tsx";

export const headerLink =
  "relative rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-x-2 aria-[current=page]:before:bottom-0 aria-[current=page]:before:h-0.5 aria-[current=page]:before:bg-primary";

export function NewTask({ label = "New task" }: { label?: string }) {
  const { canCreate, openComposer } = useCommandHost();
  return (
    <Button
      variant="primary"
      disabled={!canCreate}
      onClick={() => openComposer()}
    >
      {label}
    </Button>
  );
}

export function ListHeader({
  title,
  prefix,
  note,
  controls,
  links,
}: {
  title: string;
  prefix?: ReactNode;
  note: ReactNode;
  controls: ReactNode;
  links?: ReactNode;
}) {
  return (
    <header>
      <div className="flex flex-wrap items-center gap-2 px-2">
        <div className="flex min-h-8 min-w-0 flex-wrap content-center items-baseline gap-x-2 text-ink-muted [overflow-wrap:anywhere]">
          {prefix}
          <h1 className="text-base font-semibold text-ink">{title}</h1>
          {note}
        </div>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {controls}
          <NewTask />
        </div>
      </div>
      {links === undefined ? null : (
        <nav aria-label={title} className="mt-3 flex flex-wrap gap-1 px-1">
          {links}
        </nav>
      )}
    </header>
  );
}
