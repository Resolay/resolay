import { type ComponentProps, useId } from "react";

const control =
  "rounded-md border border-line bg-surface px-2.5 text-sm text-ink placeholder:text-ink-faint aria-invalid:border-danger";

type Labelled = { label: string; error?: string | undefined };

function Message({ id, error }: { id: string; error: string | undefined }) {
  return error === undefined ? null : (
    <p id={id} className="text-xs text-danger">
      {error}
    </p>
  );
}

export function SelectField({
  label,
  error,
  ...select
}: ComponentProps<"select"> & Labelled) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      <select
        id={id}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={error === undefined ? undefined : `${id}-message`}
        className={`h-9 ${control}`}
        {...select}
      />
      <Message id={`${id}-message`} error={error} />
    </div>
  );
}

export function TextAreaField({
  label,
  error,
  ...textarea
}: ComponentProps<"textarea"> & Labelled) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      <textarea
        id={id}
        rows={4}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={error === undefined ? undefined : `${id}-message`}
        className={`py-2 ${control}`}
        {...textarea}
      />
      <Message id={`${id}-message`} error={error} />
    </div>
  );
}
