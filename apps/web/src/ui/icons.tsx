function LineIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4">
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ComposeIcon() {
  return (
    <LineIcon d="M8.5 2.75H4.25a1.5 1.5 0 0 0-1.5 1.5v7.5a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5V7.5M11.75 2.25l2 2L8.5 9.5l-2.5.5.5-2.5z" />
  );
}

export function MenuIcon() {
  return <LineIcon d="M2.5 4h11M2.5 8h11M2.5 12h11" />;
}

export function PullRequestIcon() {
  return (
    <LineIcon d="M4.5 5.5v5m0-5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm0 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm0-3v-4a2 2 0 0 0-2-2h-2m1.75-1.75L7.5 4.5l1.75 1.75" />
  );
}

export function TeamTile({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="grid size-4.5 shrink-0 place-items-center rounded border border-line text-[10px] font-semibold"
    >
      {Array.from(name)[0]?.toUpperCase()}
    </span>
  );
}
