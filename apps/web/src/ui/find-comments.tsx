import type { TimelineItem } from "@resolay/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Names } from "../changes.ts";
import { findComments } from "../commands.ts";
import { Button } from "./button.tsx";
import { TextField } from "./text-field.tsx";
import { When } from "./when.tsx";

export function FindComments({
  items,
  names,
  jump,
}: {
  items: readonly TimelineItem[];
  names: Names;
  jump: (target: { id: string }) => void;
}) {
  const [query, setQuery] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const open = query !== null;
  const dismiss = useRef<() => void>(null);
  useEffect(() => {
    const find = (event: Event) => {
      const top = window.scrollY;
      const rows = [
        ...(form.current
          ?.closest("section")
          ?.querySelectorAll<HTMLElement>("ol > li") ?? []),
      ];
      const anchor =
        rows.findLast((el) => {
          const rect = el.getBoundingClientRect();
          return rect.bottom > 0 && rect.top < window.innerHeight;
        }) ?? null;
      const anchorTop = anchor?.getBoundingClientRect().top ?? 0;
      const opener = (event as CustomEvent<HTMLElement | null>).detail;
      dismiss.current ??= () => {
        dismiss.current = null;
        setQuery(null);
        const heading = form.current?.closest("section")?.querySelector("h2");
        (opener?.isConnected ? opener : heading)?.focus();
        requestAnimationFrame(() => {
          if (anchor?.isConnected) {
            window.scrollBy(0, anchor.getBoundingClientRect().top - anchorTop);
          } else {
            window.scrollTo(0, top);
          }
        });
      };
      setQuery((query) => query ?? "");
      form.current?.querySelector("input")?.focus();
    };
    document.addEventListener(findComments.id, find);
    return () => document.removeEventListener(findComments.id, find);
  }, []);
  useEffect(() => {
    if (!open) return;
    function close(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const selector = '[data-find-comments] *, [id^="comment-"]';
      if (!(event.target instanceof Element && event.target.matches(selector)))
        return;
      event.preventDefault();
      dismiss.current?.();
    }
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [open]);
  const comments = useMemo(
    () =>
      items.flatMap((item) => {
        const comment = item.kind === "comment" ? item.comment : item.handoff;
        return comment?.deletedAt === null ? [comment] : [];
      }),
    [items],
  );
  const needle = query?.toLowerCase();
  const results = needle
    ? comments
        .flatMap((comment) => {
          const match = comment.body.toLowerCase().indexOf(needle);
          if (match < 0) return [];
          const start = Math.max(0, match - 40);
          const end = match + needle.length + 60;
          return [{ ...comment, excerpt: comment.body.slice(start, end) }];
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  if (!open && !comments.length) return null;
  return (
    <form
      ref={form}
      className="mt-2 grid gap-2"
      data-find-comments=""
      onSubmit={(event) => event.preventDefault()}
    >
      {comments.length > 0 && (
        <Button
          className="justify-self-start"
          aria-expanded={open}
          onClick={({ currentTarget }) =>
            open ? dismiss.current?.() : findComments.run(currentTarget)
          }
        >
          {findComments.label}
        </Button>
      )}
      {open && (
        <>
          <TextField
            autoFocus
            label="Search comments"
            onChange={(event) => setQuery(event.target.value)}
            {...(query ? { hint: `${results.length} found` } : {})}
          />
          {results.map(({ id, authorId, createdAt, excerpt }) => (
            <Button
              key={id}
              type="submit"
              className="block! h-auto! w-full py-2 text-left wrap-anywhere"
              onClick={() => jump({ id: `comment-${id}` })}
            >
              {names.actor(authorId)} <When at={createdAt} />
              <span className="block font-normal">{excerpt}</span>
            </Button>
          ))}
        </>
      )}
    </form>
  );
}
