import type { Status } from "@resolay/schema";

export function StatusDot({ status }: { status: Status | undefined }) {
  return (
    <span
      aria-hidden
      className="size-2.5 shrink-0 rounded-full"
      style={{ backgroundColor: status?.color ?? "var(--line)" }}
    />
  );
}
