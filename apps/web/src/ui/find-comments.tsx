import type { TimelineItem } from "@resolay/schema";
import { useEffect, useRef, useState } from "react";
import type { Names } from "../changes.ts";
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
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    function close(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!opener.current?.form?.querySelector("input")) return;
      const selector = '[data-find-comments] *, [id^="comment-"]';
      if (!(event.target instanceof Element && event.target.matches(selector)))
        return;
      event.preventDefault();
      setQuery(null);
      opener.current?.focus();
    }
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  const pattern = query && new RegExp(RegExp.escape(query), "iu");
  const results = pattern
    ? items
        .flatMap((item) => {
          const comment = item.kind === "comment" ? item.comment : item.handoff;
          if (comment?.deletedAt !== null) return [];
          const match = pattern.exec(comment.body);
          if (!match) return [];
          const start = Math.max(0, match.index - 40);
          const end = match.index + match[0].length + 60;
          return [{ ...comment, excerpt: comment.body.slice(start, end) }];
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  return (
    <form
      className="mt-2 grid gap-2 [&>button:first-child]:w-fit"
      data-find-comments=""
      onSubmit={(event) => event.preventDefault()}
    >
      <Button
        ref={opener}
        aria-expanded={query !== null}
        onClick={() => setQuery(query ?? "")}
      >
        Find in comments
      </Button>
      {query !== null && (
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
