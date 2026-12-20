const timeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function When({
  at,
  className = "text-ink-muted",
}: {
  at: string;
  className?: string;
}) {
  return (
    <time dateTime={at} className={`text-xs ${className}`}>
      {timeFormat.format(new Date(at))}
    </time>
  );
}
