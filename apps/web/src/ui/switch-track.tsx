export function SwitchTrack({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${on ? "bg-focus" : "bg-line"}`}
    >
      <span
        className={`size-3 rounded-full bg-surface shadow-sm transition-transform ${on ? "translate-x-3" : ""}`}
      />
    </span>
  );
}
