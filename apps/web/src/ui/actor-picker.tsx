import type { ActorId } from "@resolay/schema";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { composing } from "../shell-keys.ts";
import { duplicateNames } from "../team-actors.ts";
import { MenuItem, MenuLabel, MenuSeparator } from "./menu.tsx";

type Listed = { id: ActorId; displayName: string; handle: string };
const limit = 50;

export function ActorChoices({
  actors,
  others = [],
  current,
  emptyLabel,
  emptyMessage,
  onChoose,
  showHandles = false,
}: {
  actors: readonly Listed[];
  others?: readonly Listed[];
  current?: ActorId | null;
  emptyLabel: string;
  emptyMessage?: string;
  onChoose: (id: ActorId | null) => void;
  showHandles?: boolean;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLDivElement>(null);
  const all = [...actors, ...others];
  const gone = current && !all.some(({ id }) => id === current);
  const searchable = query !== "" || gone || all.length > limit;
  const duplicates = duplicateNames([...actors, ...others]);
  useEffect(() => {
    if (searchable) return inputRef.current?.focus();
    startRef.current?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() =>
      startRef.current?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [searchable]);
  const q = query.trim().toLowerCase();
  const hit = (a: Listed) =>
    !q || `${a.displayName} ${a.handle}`.toLowerCase().includes(q);
  const shown = actors.filter(hit).slice(0, limit);
  const extra = others.filter(hit).slice(0, limit - shown.length);
  const firstId = q ? (shown[0]?.id ?? extra[0]?.id) : undefined;
  const listed = [...shown, ...extra];
  const start =
    current === null ? listed[0] : listed.find(({ id }) => id === current);
  const up = (e: KeyboardEvent) => {
    if (searchable && e.key === "ArrowUp") {
      e.preventDefault();
      inputRef.current?.focus();
    }
  };
  const render = (list: readonly Listed[]) =>
    list.map(({ id, displayName, handle }) => (
      <MenuItem
        key={id}
        current={id === current}
        ref={id === start?.id ? startRef : undefined}
        onSelect={() => onChoose(id)}
        onKeyDown={id === firstId ? up : undefined}
      >
        <span className="truncate" title={displayName}>
          {displayName}
        </span>
        {(showHandles || duplicates.has(displayName)) && (
          <span
            className="ml-auto max-w-1/2 truncate text-ink-muted text-xs"
            title={`@${handle}`}
          >
            @{handle}
          </span>
        )}
      </MenuItem>
    ));
  const note = q ? "No matching people." : emptyMessage;
  return (
    <>
      {searchable && (
        <input
          ref={inputRef}
          type="search"
          aria-label="Filter people"
          placeholder="Filter people…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (composing(e.nativeEvent)) return e.stopPropagation();
            if (e.key !== "ArrowDown")
              return e.key !== "Escape" && e.stopPropagation();
            e.preventDefault();
            e.currentTarget
              .closest('[role="menu"]')
              ?.querySelector<HTMLElement>('[role="menuitem"]')
              ?.focus();
          }}
          className="sticky top-0 mb-1 h-8 w-full rounded-md border border-field-boundary bg-surface px-2 text-xs text-ink placeholder:text-ink-muted"
        />
      )}
      {!q && (
        <MenuItem
          current={current === null}
          onSelect={() => onChoose(null)}
          onKeyDown={up}
        >
          {emptyLabel}
        </MenuItem>
      )}
      {render(shown)}
      {extra.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>Not in this team</MenuLabel>
          {render(extra)}
        </>
      )}
      {shown.length + extra.length === 0 && note && (
        <p className="px-2 py-1.5 text-xs text-ink-muted">{note}</p>
      )}
    </>
  );
}
