const bars = [0, 1, 2, 3];

export function LoadingRows() {
  return (
    <div role="status" className="mt-4 grid gap-px">
      <span className="sr-only">Loading…</span>
      {bars.map((bar) => (
        <div
          key={bar}
          aria-hidden
          className="h-10 animate-pulse rounded-md bg-hover motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}
