const timeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function shownTime(at: string): string {
  return timeFormat.format(new Date(at));
}

export function When({
  at,
  className = "text-ink-muted",
}: {
  at: string;
  className?: string;
}) {
  return (
    <time dateTime={at} className={`text-xs ${className}`}>
      {shownTime(at)}
    </time>
  );
}
