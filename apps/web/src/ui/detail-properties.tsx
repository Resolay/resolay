import { type ReactNode, useId } from "react";
import { createPortal } from "react-dom";
import { ErrorAlert } from "./form-alert.tsx";

export function DetailDisclosure({
  label,
  summary,
  expanded,
  onToggle,
  error = null,
  children,
}: {
  label: string;
  summary?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  error?: Error | null;
  children: ReactNode;
}) {
  const regionId = useId();
  return (
    <div className="grid gap-2">
      <h2 className="text-[13px] font-medium">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={regionId}
          onClick={onToggle}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 hover:bg-hover lg:hidden"
        >
          <span className="flex items-center gap-2">
            {label}
            {expanded ? null : summary}
          </span>
          <span aria-hidden className="text-ink-muted">
            {expanded ? "▴" : "▾"}
          </span>
        </button>
        <span className="text-ink-muted max-lg:hidden">{label}</span>
      </h2>
      <ErrorAlert error={error} />
      <section
        id={regionId}
        aria-label={label}
        className={`grid gap-1 ${expanded ? "" : "max-lg:hidden"}`}
      >
        {children}
      </section>
    </div>
  );
}

export function Property({
  label,
  underTitle = null,
  time,
  children,
}: {
  label: string;
  underTitle?: HTMLElement | null;
  time?: ReactNode;
  children: ReactNode;
}) {
  if (underTitle)
    return createPortal(
      <div
        data-property={label}
        className="flex max-w-full min-w-0 scroll-my-16"
      >
        <div className="min-w-0">{children}</div>
        {time}
      </div>,
      underTitle,
    );
  return (
    <div
      data-property={label}
      className="scroll-my-16 grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2"
    >
      <span className="text-[13px] text-ink-muted">{label}</span>
      <div className="flex min-w-0">
        <div className="min-w-0 flex-1">{children}</div>
        {time}
      </div>
    </div>
  );
}

export const pickerTrigger =
  "flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] any-pointer-coarse:min-h-11 not-aria-disabled:hover:bg-hover aria-disabled:cursor-not-allowed";
