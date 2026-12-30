import type { ReactNode } from "react";
import type { ComposeContext } from "../compose-draft.ts";
import { Button, type ButtonVariant } from "../ui/button.tsx";
import { useCommandHost } from "./command-host.tsx";

export const headerLink =
  "relative rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-x-2 aria-[current=page]:before:bottom-0 aria-[current=page]:before:h-0.5 aria-[current=page]:before:bg-primary";

export function NewTask({
  variant = "primary",
  context,
}: {
  variant?: ButtonVariant;
  context?: ComposeContext | undefined;
}) {
  const { canCreate, openComposer } = useCommandHost();
  return (
    <Button
      variant={variant}
      disabled={!canCreate}
      onClick={() => openComposer(context)}
    >
      New task
    </Button>
  );
}

export function ListHeader({
  title,
  titleControl,
  star,
  prefix,
  note,
  controls,
  links,
  newTask,
}: {
  title: string;
  titleControl?: ReactNode;
  star?: ReactNode;
  prefix?: ReactNode;
  note: ReactNode;
  controls: ReactNode;
  links?: ReactNode;
  newTask?: ComposeContext;
}) {
  return (
    <header>
      <div className="flex flex-wrap items-center gap-2 px-2">
        <div className="flex min-h-8 min-w-0 flex-wrap content-center items-baseline gap-x-2 text-ink-muted [overflow-wrap:anywhere] has-[+button]:max-w-[calc(100%-2.5rem)] md:max-lg:min-h-0 md:max-lg:min-w-28 md:max-lg:flex-1 md:max-lg:flex-nowrap md:max-lg:whitespace-nowrap">
          {prefix}
          <h1
            title={title}
            className="min-w-0 max-w-full text-base font-semibold text-ink md:max-lg:truncate"
          >
            {titleControl ?? title}
          </h1>
          {note}
        </div>
        {star}
        <div className="ml-auto flex flex-wrap justify-end gap-2 max-lg:gap-1.5 md:max-lg:gap-1">
          {controls}
          <NewTask context={newTask} />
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
