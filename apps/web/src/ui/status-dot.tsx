import type { Status, StatusType } from "@resolay/schema";
import { type ReactNode, useId } from "react";

const disc = <circle cx="7" cy="7" r="7" fill="currentColor" />;

function ring(pathLength?: number) {
  return (
    <circle
      cx="7"
      cy="7"
      r="6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      pathLength={pathLength}
      strokeDasharray={pathLength === undefined ? undefined : "1 1"}
    />
  );
}

function discWithout(maskId: string, glyph: string) {
  return (
    <>
      <mask id={maskId}>
        <rect width="14" height="14" fill="white" />
        <path
          d={glyph}
          fill="none"
          stroke="black"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </mask>
      <circle
        cx="7"
        cy="7"
        r="7"
        fill="currentColor"
        mask={`url(#${maskId})`}
      />
    </>
  );
}

const shapes: Record<StatusType, (maskId: string) => ReactNode> = {
  triage: () => disc,
  backlog: () => ring(16),
  unstarted: () => ring(),
  started: () => (
    <>
      {ring()}
      <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
    </>
  ),
  completed: (maskId) => discWithout(maskId, "M4 7.25l2 2 4-4.25"),
  canceled: (maskId) =>
    discWithout(maskId, "M4.75 4.75l4.5 4.5m0-4.5l-4.5 4.5"),
};

export function StatusDot({
  status,
  muted = false,
}: {
  status: Status | undefined;
  muted?: boolean;
}) {
  const maskId = useId();
  return (
    <svg
      aria-hidden
      viewBox="0 0 14 14"
      data-status-type={status?.type ?? "unknown"}
      className={muted ? "size-4 shrink-0 text-ink-muted" : "size-3 shrink-0"}
      style={muted ? undefined : { color: status?.color ?? "var(--ink-muted)" }}
    >
      {status === undefined ? ring(8) : shapes[status.type](maskId)}
    </svg>
  );
}
