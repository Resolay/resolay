import type { ReactNode } from "react";

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="grid gap-3">
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export const rows =
  "relative overflow-hidden rounded-lg border border-line bg-surface";

export const rowActionsColumn =
  "sticky right-0 bg-surface shadow-[inset_1px_0_0_var(--line)]";

export const row =
  "flex min-h-11 items-center gap-3 border-line border-b px-3 py-1.5 text-[13px] last:border-b-0";
