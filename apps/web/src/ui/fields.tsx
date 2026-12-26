import { type ComponentProps, useId, useState } from "react";
import { MarkdownEditor, type MarkdownEditorProps } from "./markdown.tsx";

const control =
  "rounded-md border border-field-boundary bg-surface px-2.5 text-sm text-ink placeholder:text-ink-muted aria-invalid:border-danger";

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
        className={`h-9 min-w-0 ${control}`}
        {...select}
      />
      <Message id={`${id}-message`} error={error} />
    </div>
  );
}

export function MarkdownField({
  label,
  error,
  hint,
  name,
  defaultValue = "",
  onChange,
  ...editor
}: Omit<MarkdownEditorProps, "label" | "defaultValue" | "invalid"> &
  Labelled & {
    name?: string;
    defaultValue?: string;
    hint?: string | false | undefined;
  }) {
  const id = useId();
  const [value, setValue] = useState(defaultValue);
  return (
    <div className="grid gap-1.5">
      <span id={`${id}-label`} className="text-[13px] font-medium">
        {label}
      </span>
      <MarkdownEditor
        label={{
          "aria-labelledby": `${id}-label`,
          "aria-describedby": `${id}-hint`,
        }}
        defaultValue={defaultValue}
        invalid={error !== undefined}
        onChange={(markdown) => {
          setValue(markdown);
          onChange?.(markdown);
        }}
        {...editor}
      />
      <p id={`${id}-hint`} className="text-xs text-ink-muted empty:hidden">
        {hint}
      </p>
      {name === undefined ? null : (
        <input type="hidden" name={name} value={value} />
      )}
      <Message id={`${id}-message`} error={error} />
    </div>
  );
}
