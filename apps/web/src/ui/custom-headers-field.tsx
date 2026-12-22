import {
  type WebhookCustomHeader,
  type WebhookCustomHeaderInput,
  webhookCustomHeadersMax,
} from "@resolay/schema";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  customHeaderErrorsOf,
  type HeadersDraft,
  keepHeaders,
} from "../webhooks.ts";
import { Button } from "./button.tsx";
import { FormAlert } from "./form-alert.tsx";
import { TextField } from "./text-field.tsx";
import { useFocusOnMount } from "./use-focus-on-mount.ts";

export function useCustomHeaders() {
  const [draft, setDraft] = useState<HeadersDraft>(keepHeaders);
  const [invalid, setInvalid] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  return {
    draft,
    invalid,
    change(next: HeadersDraft) {
      setDraft(next);
      setInvalid(new Map());
    },
    accepts(headers: readonly WebhookCustomHeaderInput[] | undefined) {
      const errors = customHeaderErrorsOf(headers);
      setInvalid(errors);
      return errors.size === 0;
    },
  };
}

export type CustomHeaders = ReturnType<typeof useCustomHeaders>;

export const storedHeadersNote =
  "Sent with every delivery. Their values are stored encrypted and never shown.";

const newHeadersHint =
  "Sent with every delivery. Each value is stored encrypted and never shown again.";

const replacingHint =
  "Saving replaces the stored headers with these. Each value is stored encrypted and never shown again.";

const removingHint = "Saving removes the stored headers.";

const urlChangeWarning =
  "Changing the URL removes the stored headers. Enter them again with Replace headers to keep sending them.";

function hintOf(draft: HeadersDraft, hasStored: boolean): string {
  if (!hasStored) return newHeadersHint;
  switch (draft.kind) {
    case "keep":
      return storedHeadersNote;
    case "remove":
      return removingHint;
    case "replace":
      return replacingHint;
  }
}

export function CustomHeadersField({
  headers,
  stored,
  urlChanged,
  errors,
}: {
  headers: CustomHeaders;
  stored: readonly WebhookCustomHeader[];
  urlChanged: boolean;
  errors: ReadonlyMap<string, string>;
}) {
  const hintId = useId();
  const firstAction = useRef<HTMLButtonElement>(null);
  const { draft } = headers;
  const hasStored = stored.length > 0;
  const keeping = draft.kind === "keep" && hasStored;
  const rows = draft.kind === "replace" ? draft.rows : [];
  const error = errors.get("/customHeaders");
  const addRow = () =>
    headers.change({
      kind: "replace",
      rows: [...rows, Math.max(-1, ...rows) + 1],
    });
  const changeKeepingFocus = (next: HeadersDraft) => {
    flushSync(() => headers.change(next));
    firstAction.current?.focus();
  };
  return (
    <fieldset aria-describedby={hintId} className="grid gap-2">
      <legend className="text-[13px] font-medium">Custom headers</legend>
      <p
        id={hintId}
        className={`-mt-1 text-xs ${error === undefined ? "text-ink-muted" : "text-danger"}`}
      >
        {error ?? hintOf(draft, hasStored)}
      </p>
      {keeping ? <StoredHeaderNames stored={stored} /> : null}
      {rows.map((row, index) => (
        <HeaderRow
          key={row}
          index={index}
          errors={errors}
          onRemove={() =>
            changeKeepingFocus({
              kind: "replace",
              rows: rows.filter((each) => each !== row),
            })
          }
        />
      ))}
      <div className="flex flex-wrap gap-2">
        {keeping ? (
          <>
            <Button ref={firstAction} onClick={addRow}>
              Replace headers
            </Button>
            <Button
              variant="ghost"
              onClick={() => changeKeepingFocus({ kind: "remove" })}
            >
              Remove headers
            </Button>
          </>
        ) : draft.kind === "remove" ? null : (
          <Button
            ref={firstAction}
            disabled={rows.length >= webhookCustomHeadersMax}
            onClick={addRow}
          >
            Add header
          </Button>
        )}
        {draft.kind !== "keep" && hasStored ? (
          <Button
            ref={draft.kind === "remove" ? firstAction : undefined}
            variant="ghost"
            onClick={() => changeKeepingFocus(keepHeaders)}
          >
            Keep current headers
          </Button>
        ) : null}
      </div>
      {rows.length >= webhookCustomHeadersMax ? (
        <p className="text-xs text-ink-muted">
          A webhook sends at most {webhookCustomHeadersMax} custom headers.
        </p>
      ) : null}
      {keeping && urlChanged ? <FormAlert>{urlChangeWarning}</FormAlert> : null}
    </fieldset>
  );
}

function HeaderRow({
  index,
  errors,
  onRemove,
}: {
  index: number;
  errors: ReadonlyMap<string, string>;
  onRemove: () => void;
}) {
  const name = useFocusOnMount<HTMLInputElement>();
  const number = index + 1;
  return (
    <fieldset className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start">
      <legend className="sr-only">Header {number}</legend>
      <TextField
        ref={name}
        label="Name"
        name="customHeaderName"
        required
        autoComplete="off"
        spellCheck={false}
        placeholder="Authorization"
        error={errors.get(`/customHeaders/${index}/name`)}
      />
      <TextField
        label="Value"
        name="customHeaderValue"
        type="password"
        required
        autoComplete="new-password"
        spellCheck={false}
        error={errors.get(`/customHeaders/${index}/value`)}
      />
      <Button
        variant="ghost"
        aria-label={`Remove header ${number}`}
        className="justify-self-start sm:mt-6.5"
        onClick={onRemove}
      >
        Remove
      </Button>
    </fieldset>
  );
}

export function StoredHeaderNames({
  stored,
}: {
  stored: readonly WebhookCustomHeader[];
}) {
  return (
    <ul aria-label="Stored headers" className="flex flex-wrap gap-1.5">
      {stored.map(({ name }) => (
        <li
          key={name}
          className="rounded border border-line px-1.5 py-0.5 font-mono text-xs"
        >
          {name}
        </li>
      ))}
    </ul>
  );
}
