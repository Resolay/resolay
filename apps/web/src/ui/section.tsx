import type { ReactNode, Ref } from "react";

export function Section({
  title,
  headingId,
  headingRef,
  children,
}: {
  title: string;
  headingId?: string | undefined;
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="grid gap-3">
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={
          headingId === undefined && headingRef === undefined ? undefined : -1
        }
        className={`text-base font-semibold${headingId === undefined ? "" : " scroll-mt-14 md:scroll-mt-2"}`}
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

export const rows =
  "relative overflow-hidden rounded-lg border border-line bg-surface";

export const row =
  "flex min-h-11 items-center gap-3 border-line border-b px-3 py-1.5 text-[13px] last:border-b-0";
