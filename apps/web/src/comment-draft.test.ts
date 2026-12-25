import { ActorId, TaskId } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type DraftStorage,
  forgetCommentDrafts,
  keepCommentDraft,
  keptCommentDraft,
} from "./comment-draft.ts";

const ada = ActorId.parse("01938f3e-0000-7000-8000-000000000021");
const grace = ActorId.parse("01938f3e-0000-7000-8000-000000000022");
const firstTask = TaskId.parse("01938f3e-0000-7000-8000-000000000031");
const secondTask = TaskId.parse("01938f3e-0000-7000-8000-000000000032");

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function refusingStorage(): DraftStorage {
  const refuse = () => {
    throw new DOMException("Storage refused", "QuotaExceededError");
  };
  return {
    getItem: refuse,
    setItem: refuse,
    removeItem: refuse,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("comment draft store", () => {
  test("keeps one draft per task for the signed-in person and removes it when emptied", () => {
    const storage = memoryStorage();
    keepCommentDraft(ada, firstTask, "First comment", storage);
    keepCommentDraft(ada, secondTask, "Second comment", storage);

    expect(keptCommentDraft(ada, firstTask, storage)).toBe("First comment");
    expect(keptCommentDraft(ada, secondTask, storage)).toBe("Second comment");

    keepCommentDraft(ada, firstTask, "   ", storage);
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");
    expect(keptCommentDraft(ada, secondTask, storage)).toBe("Second comment");

    keepCommentDraft(ada, secondTask, "", storage);
    expect(keptCommentDraft(ada, secondTask, storage)).toBe("");
    expect(storage.data.size).toBe(0);
  });

  test("deletes the first person's drafts when another person reads or writes", () => {
    const storage = memoryStorage();
    keepCommentDraft(ada, firstTask, "Ada's note", storage);

    expect(keptCommentDraft(grace, firstTask, storage)).toBe("");
    expect(storage.data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");

    keepCommentDraft(ada, firstTask, "Ada's second note", storage);
    keepCommentDraft(grace, secondTask, "Grace's note", storage);

    expect(keptCommentDraft(grace, firstTask, storage)).toBe("");
    expect(keptCommentDraft(grace, secondTask, storage)).toBe("Grace's note");
  });

  test("forgets all drafts on sign-out and forgets only another person's drafts when keeping a person", () => {
    const storage = memoryStorage();
    keepCommentDraft(ada, firstTask, "Keep for Ada", storage);

    forgetCommentDrafts(ada, storage);
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("Keep for Ada");

    forgetCommentDrafts(grace, storage);
    expect(storage.data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");

    keepCommentDraft(ada, firstTask, "Cleared on sign-out", storage);
    forgetCommentDrafts(undefined, storage);
    expect(storage.data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");
  });

  test("ignores and clears corrupt stored data", () => {
    const storage = memoryStorage();
    storage.setItem("resolay-comment-drafts", "{not json");
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");
    expect(storage.data.size).toBe(0);

    storage.setItem(
      "resolay-comment-drafts",
      JSON.stringify({ userId: ada, drafts: [] }),
    );
    expect(keptCommentDraft(ada, firstTask, storage)).toBe("");
    expect(storage.data.size).toBe(0);
  });

  test("does not throw when storage is refused or sessionStorage is blocked", () => {
    const refused = refusingStorage();
    expect(() =>
      keepCommentDraft(ada, firstTask, "Still typing", refused),
    ).not.toThrow();
    expect(keptCommentDraft(ada, firstTask, refused)).toBe("");
    expect(() => forgetCommentDrafts(undefined, refused)).not.toThrow();
    expect(() => forgetCommentDrafts(ada, refused)).not.toThrow();

    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    expect(() => keepCommentDraft(ada, firstTask, "Blocked")).not.toThrow();
    expect(keptCommentDraft(ada, firstTask)).toBe("");
    expect(() => forgetCommentDrafts()).not.toThrow();
  });
});
