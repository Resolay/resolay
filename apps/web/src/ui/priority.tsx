import type { Priority } from "@resolay/schema";
import { MenuItem, useMenuStart } from "./menu.tsx";

export const priorities = [
  { value: 1, label: "Urgent", bars: 3 },
  { value: 2, label: "High", bars: 3 },
  { value: 3, label: "Medium", bars: 2 },
  { value: 4, label: "Low", bars: 1 },
  { value: 0, label: "No priority", bars: 0 },
] as const;

const noPriority = priorities[4];

export function priorityOf(priority: Priority) {
  return priorities.find((each) => each.value === priority) ?? noPriority;
}

export function PriorityIcon({
  priority,
  decorative = false,
}: {
  priority: Priority;
  decorative?: boolean;
}) {
  const { value, label, bars } = priorityOf(priority);
  const shape =
    value === 1 ? (
      <>
        <rect width="14" height="14" x="1" y="1" rx="3" fill="var(--danger)" />
        <path
          d="M8 4.5v4M8 11.5v.01"
          stroke="var(--surface)"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    ) : value === 0 ? (
      <path
        d="M2 8h2.5M6.75 8h2.5M11.5 8h2.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    ) : (
      [0, 1, 2].map((bar) => (
        <rect
          key={bar}
          x={2 + bar * 5}
          y={10 - bar * 3}
          width="3"
          height={4 + bar * 3}
          rx="1"
          fill={bar < bars ? "currentColor" : "var(--line)"}
        />
      ))
    );
  const className = "size-4 shrink-0 text-ink-muted";
  return decorative ? (
    <svg viewBox="0 0 16 16" className={className} aria-hidden>
      {shape}
    </svg>
  ) : (
    <svg
      viewBox="0 0 16 16"
      className={className}
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {shape}
    </svg>
  );
}

export function PriorityChoices({
  current,
  onChoose,
}: {
  current: Priority;
  onChoose: (priority: Priority) => void;
}) {
  const start = useMenuStart();
  return priorities.map(({ value, label }) => (
    <MenuItem
      key={value}
      current={value === current}
      ref={value === current ? start : undefined}
      onSelect={() => onChoose(value)}
    >
      <PriorityIcon priority={value} decorative />
      {label}
    </MenuItem>
  ));
}
