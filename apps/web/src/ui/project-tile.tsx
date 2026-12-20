export function ProjectTile({
  name,
  compact = false,
}: {
  name: string;
  compact?: boolean;
}) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 18 18"
      className={
        compact ? "size-4 shrink-0 text-ink-muted" : "size-4.5 shrink-0"
      }
    >
      <rect
        x="0.5"
        y="0.5"
        width="17"
        height="17"
        rx="3.5"
        fill="none"
        className="stroke-line"
      />
      <text
        x="9"
        y="9"
        textAnchor="middle"
        dominantBaseline="central"
        fill="currentColor"
        className="text-[10px] font-semibold"
      >
        {Array.from(name)[0]?.toUpperCase()}
      </text>
    </svg>
  );
}
