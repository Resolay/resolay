const timeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function When({ at }: { at: string }) {
  return (
    <time dateTime={at} className="text-xs text-ink-muted">
      {timeFormat.format(new Date(at))}
    </time>
  );
}
