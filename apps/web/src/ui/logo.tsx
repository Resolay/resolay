export function Logo() {
  return (
    <svg
      viewBox="0 0 32 32"
      className="size-8 text-ink"
      role="img"
      aria-label="Resolay"
    >
      <title>Resolay</title>
      <rect width="32" height="32" rx="7" fill="currentColor" />
      <circle
        cx="12"
        cy="16"
        r="5"
        fill="none"
        stroke="var(--canvas)"
        strokeWidth="2.5"
      />
      <circle
        cx="20"
        cy="16"
        r="5"
        fill="none"
        stroke="var(--ink-faint)"
        strokeWidth="2.5"
      />
    </svg>
  );
}
