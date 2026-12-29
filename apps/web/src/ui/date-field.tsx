import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { calendarDay, shortDay } from "../due.ts";
import { pickerTrigger } from "./detail-properties.tsx";
import { useWriteTrigger } from "./menu.tsx";

export function DateField({
  name,
  date,
  open,
  onOpenChange,
  onChange,
  returnFocus,
  busy = false,
  disabled = false,
}: {
  name: string;
  date: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (date: string | null, base: string | null) => void;
  returnFocus?: HTMLElement | null;
  busy?: boolean;
  disabled?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const focusDate = useCallback((input: HTMLInputElement | null) => {
    input?.focus();
  }, []);
  const [base, setBase] = useState(date);
  const offline = useWriteTrigger();
  const shown =
    date === null
      ? `No ${name.toLowerCase()}`
      : shortDay(date, calendarDay(new Date()));
  if (open) {
    return (
      <input
        ref={focusDate}
        type="date"
        aria-label={name}
        className={pickerTrigger}
        defaultValue={date ?? ""}
        onFocus={() => setBase(date)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          const input = event.currentTarget;
          if (event.key === "Escape") input.value = base ?? "";
          flushSync(() => input.blur());
          (returnFocus?.isConnected ? returnFocus : trigger.current)?.focus();
        }}
        onBlur={({ currentTarget: input }) => {
          onOpenChange(false);
          if (!input.validity.badInput && input.value !== (base ?? ""))
            onChange(input.value || null, base);
        }}
      />
    );
  }
  return (
    <div className="flex items-center gap-1">
      <button
        {...offline}
        ref={trigger}
        type="button"
        aria-label={`${name}: ${shown}`}
        aria-busy={busy}
        aria-disabled={disabled || busy || Boolean(offline["aria-disabled"])}
        className={`${pickerTrigger} aria-busy:cursor-progress! aria-busy:transition-opacity aria-busy:delay-300 aria-busy:opacity-50`}
        disabled={disabled}
        onClick={() => {
          if (!busy) onOpenChange(true);
        }}
      >
        {shown}
      </button>
      {date === null || disabled ? null : (
        <button
          {...offline}
          type="button"
          aria-label={`Clear ${name.toLowerCase()}`}
          className="hit-area shrink-0 px-2"
          onClick={() => {
            trigger.current?.focus();
            onChange(null, date);
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}
