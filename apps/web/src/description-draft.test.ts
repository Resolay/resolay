import { describe, expect, test } from "vitest";
import {
  isNewerThanTheRefusedSave,
  pendingSave,
  preconditionFailed,
  receiveSnapshot,
  resolveConflict,
  savedAs,
  startDraft,
} from "./description-draft.ts";

const normalize = (markdown: string) => markdown.trim();
const draft = startDraft({ version: 3, description: "first " }, normalize);

describe("a description draft", () => {
  test("a refused save is retried only against a strictly newer task, so a saved answer with the refused version cannot resend the save forever", () => {
    expect(
      isNewerThanTheRefusedSave(draft, { version: 4, description: "first " }),
    ).toBe(true);
    expect(
      isNewerThanTheRefusedSave(draft, { version: 3, description: "first " }),
    ).toBe(false);
    expect(
      isNewerThanTheRefusedSave(draft, { version: 2, description: "older" }),
    ).toBe(false);
  });

  test("holding what the server has saves nothing", () => {
    expect(pendingSave(draft, "first")).toBeNull();
  });

  test("an edit saves with the version it started from as If-Match", () => {
    expect(pendingSave(draft, "edited")).toEqual({
      ifMatch: '"3"',
      description: "edited",
    });
  });

  test("a write to another field moves the base and leaves the editor alone", () => {
    const outcome = receiveSnapshot(
      draft,
      { version: 4, description: "first " },
      "edited",
      normalize,
    );
    expect(outcome.kind).toBe("unchanged");
    expect(pendingSave(outcome.draft, "edited")?.ifMatch).toBe('"4"');
  });

  test("an older snapshot changes nothing", () => {
    const outcome = receiveSnapshot(
      draft,
      { version: 2, description: "older" },
      "first",
      normalize,
    );
    expect(outcome).toEqual({ kind: "unchanged", draft });
  });

  test("a newer description replaces an editor with no unsaved edits", () => {
    const outcome = receiveSnapshot(
      draft,
      { version: 4, description: "theirs" },
      "first",
      normalize,
    );
    expect(outcome).toMatchObject({
      kind: "replace-editor",
      markdown: "theirs",
    });
    expect(pendingSave(outcome.draft, "theirs")).toBeNull();
  });

  test("a newer description during an edit keeps the edit and holds saving until resolved", () => {
    const outcome = receiveSnapshot(
      draft,
      { version: 4, description: "theirs" },
      "mine",
      normalize,
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.draft.conflict).toEqual({
      version: 4,
      description: "theirs",
    });
    expect(pendingSave(outcome.draft, "mine")).toBeNull();
  });

  test("a 412 whose newer version kept the description retries with the newer version", () => {
    const retried = preconditionFailed(
      draft,
      { version: 5, description: "first " },
      "mine",
      normalize,
    );
    expect(pendingSave(retried, "mine")).toEqual({
      ifMatch: '"5"',
      description: "mine",
    });
  });

  test("a 412 with a newer description keeps the editor text and shows the newer version", () => {
    const conflicted = preconditionFailed(
      draft,
      { version: 5, description: "theirs" },
      "mine",
      normalize,
    );
    expect(conflicted.conflict).toEqual({ version: 5, description: "theirs" });
    expect(pendingSave(conflicted, "mine")).toBeNull();
  });

  test("a 412 whose newer version already holds the edit settles without a conflict", () => {
    const settled = preconditionFailed(
      draft,
      { version: 5, description: "mine" },
      "mine",
      normalize,
    );
    expect(settled.conflict).toBeNull();
    expect(pendingSave(settled, "mine")).toBeNull();
  });

  test("keeping mine saves over the newer version", () => {
    const conflicted = preconditionFailed(
      draft,
      { version: 5, description: "theirs" },
      "mine",
      normalize,
    );
    expect(pendingSave(resolveConflict(conflicted, normalize), "mine")).toEqual(
      {
        ifMatch: '"5"',
        description: "mine",
      },
    );
  });

  test("keeping mine saves even when the editor went back to the text from before the conflict", () => {
    const conflicted = preconditionFailed(
      draft,
      { version: 5, description: "theirs" },
      "edited",
      normalize,
    );
    expect(
      pendingSave(resolveConflict(conflicted, normalize), "first"),
    ).toEqual({
      ifMatch: '"5"',
      description: "first",
    });
  });

  test("a save settles on the text it sent, even text that normalizes differently", () => {
    const sent = "  sent with leading spaces";
    const settled = savedAs({ version: 4, description: sent }, sent);
    expect(normalize(sent)).not.toBe(sent);
    expect(pendingSave(settled, sent)).toBeNull();
  });

  test("taking the newer version makes it the base with nothing to save", () => {
    const conflicted = preconditionFailed(
      draft,
      { version: 5, description: "theirs" },
      "mine",
      normalize,
    );
    const taken = resolveConflict(conflicted, normalize);
    expect(taken.base).toEqual({ version: 5, description: "theirs" });
    expect(pendingSave(taken, "theirs")).toBeNull();
  });
});
