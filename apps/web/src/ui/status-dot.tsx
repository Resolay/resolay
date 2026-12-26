import type { Status, StatusId, StatusType } from "@resolay/schema";
import { type ReactNode, useId } from "react";
import { MenuItem, useMenuStart } from "./menu.tsx";

const disc = <circle cx="7" cy="7" r="7" fill="currentColor" />;

function ring(dashed: boolean) {
  return (
    <circle
      cx="7"
      cy="7"
      r="6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      pathLength={dashed ? 16 : undefined}
      strokeDasharray={dashed ? "1 1" : undefined}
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
  backlog: () => ring(true),
  unstarted: () => ring(false),
  started: () => (
    <>
      {ring(false)}
      <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
    </>
  ),
  completed: (maskId) => discWithout(maskId, "M4 7.25l2 2 4-4.25"),
  canceled: (maskId) =>
    discWithout(maskId, "M4.75 4.75l4.5 4.5m0-4.5l-4.5 4.5"),
};

export function StatusDot({
  status,
}: {
  status: Pick<Status, "type" | "color"> | undefined;
}) {
  const maskId = useId();
  return (
    <svg
      aria-hidden
      viewBox="0 0 14 14"
      data-status-type={status?.type ?? "unknown"}
      className="size-3 shrink-0"
      style={{ color: status?.color ?? "var(--line)" }}
    >
      {status === undefined ? disc : shapes[status.type](maskId)}
    </svg>
  );
}

export function StatusChoices({
  statuses,
  current,
  onChoose,
}: {
  statuses: readonly Status[];
  current: StatusId | null;
  onChoose: (id: StatusId) => void;
}) {
  const start = useMenuStart();
  return [...statuses]
    .sort((a, b) => a.position - b.position)
    .map((status) => (
      <MenuItem
        key={status.id}
        current={status.id === current}
        ref={status.id === current ? start : undefined}
        onSelect={() => onChoose(status.id)}
      >
        <StatusDot status={status} />
        <span className="truncate">{status.name}</span>
      </MenuItem>
    ));
}
