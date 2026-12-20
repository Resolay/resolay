import { type ComponentProps, useId } from "react";

type TextFieldProps = ComponentProps<"input"> & {
  label: string;
  hint?: string;
  error?: string | undefined;
};

export function TextField({ label, hint, error, ...input }: TextFieldProps) {
  const id = useId();
  const messageId = `${id}-message`;
  const message = error ?? hint;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium text-ink">
        {label}
      </label>
      <input
        id={id}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={message === undefined ? undefined : messageId}
        className="h-9 min-w-0 rounded-md border border-field-boundary bg-surface px-2.5 text-sm text-ink placeholder:text-ink-muted aria-invalid:border-danger"
        {...input}
      />
      <div
        aria-live="polite"
        className={message === undefined ? "sr-only" : undefined}
      >
        {message === undefined ? null : (
          <p
            id={messageId}
            className={`text-xs ${error === undefined ? "text-ink-muted" : "text-danger"}`}
          >
            {message}
          </p>
        )}
      </div>
    </div>
  );
}
