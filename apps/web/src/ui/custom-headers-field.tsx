import type {
  WebhookCustomHeadersInput,
  WebhookSubscription,
} from "@resolay/schema";
import { useId, useRef } from "react";
import { Button } from "./button.tsx";
import { TextField } from "./text-field.tsx";
import { useFocusOnMount } from "./use-focus-on-mount.ts";

type Header = WebhookCustomHeadersInput[number];

const emptyHeader: Header = { name: "", value: "" };

export function CustomHeadersField({
  stored,
  replacement,
  submitted,
  onChange,
  errors: submittedErrors,
}: {
  stored: WebhookSubscription["customHeaders"];
  replacement: Header[] | undefined;
  submitted: Header[] | undefined;
  onChange: (replacement: Header[] | undefined) => void;
  errors: ReadonlyMap<string, string>;
}) {
  const hintId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const errors: ReadonlyMap<string, string> =
    replacement === submitted ? submittedErrors : new Map();
  const error = errors.get("/customHeaders");
  const hasStored = stored.length > 0;
  const keeping = hasStored && replacement === undefined;
  const rows = replacement ?? [];
  return (
    <fieldset aria-describedby={hintId} className="grid min-w-0 gap-2">
      <legend className="text-[13px] font-medium">Custom headers</legend>
      <p id={hintId} className="-mt-1 text-xs text-ink-muted">
        Secret headers sent with every delivery. Resolay never shows a stored
        value. Changing the URL removes the stored headers.
        {hasStored && !keeping
          ? " Saving replaces them with the headers below. Save with none to remove them all."
          : null}
      </p>
      {error === undefined ? null : (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      {keeping ? (
        <ul aria-label="Stored headers" className="font-mono text-xs">
          {stored.map(({ name }) => (
            <li key={name} className="break-all">
              {name}
            </li>
          ))}
        </ul>
      ) : null}
      {Object.entries(rows).map(([index, header]) => (
        <HeaderRow
          key={index}
          index={Number(index)}
          header={header}
          errors={errors}
          onChange={(changed) => onChange(rows.with(Number(index), changed))}
          onRemove={() => {
            onChange(rows.toSpliced(Number(index), 1));
            if (Number(index) === rows.length - 1) addButton.current?.focus();
          }}
        />
      ))}
      <div className="flex flex-wrap gap-2">
        {hasStored ? (
          <Button onClick={() => onChange(keeping ? [emptyHeader] : undefined)}>
            {keeping ? "Replace headers" : "Keep current headers"}
          </Button>
        ) : null}
        {keeping ? null : (
          <Button
            ref={addButton}
            onClick={() => onChange([...rows, emptyHeader])}
          >
            Add header
          </Button>
        )}
      </div>
    </fieldset>
  );
}

function HeaderRow({
  index,
  header,
  errors,
  onChange,
  onRemove,
}: {
  index: number;
  header: Header;
  errors: ReadonlyMap<string, string>;
  onChange: (header: Header) => void;
  onRemove: () => void;
}) {
  const nameInput = useFocusOnMount<HTMLInputElement>();
  return (
    <fieldset
      aria-label={`Header ${index + 1}`}
      className="grid min-w-0 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-start"
    >
      <TextField
        ref={nameInput}
        label="Name"
        autoComplete="off"
        spellCheck={false}
        value={header.name}
        onChange={(event) => onChange({ ...header, name: event.target.value })}
        error={errors.get(`/customHeaders/${index}/name`)}
      />
      <TextField
        label="Value"
        type="password"
        autoComplete="new-password"
        value={header.value}
        onChange={(event) => onChange({ ...header, value: event.target.value })}
        error={errors.get(`/customHeaders/${index}/value`)}
      />
      <Button
        variant="ghost"
        className="justify-self-start sm:mt-6.5"
        onClick={onRemove}
      >
        Remove header
      </Button>
    </fieldset>
  );
}
