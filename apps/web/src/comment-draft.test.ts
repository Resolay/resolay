import { ActorId, TaskId } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  forgetCommentDrafts,
  forgetSentCommentDraft,
  keepCommentDraft,
  keptCommentDraft,
} from "./comment-draft.ts";

const ada = ActorId.parse("01938f3e-0000-7000-8000-000000000021");
const grace = ActorId.parse("01938f3e-0000-7000-8000-000000000022");
const firstTask = TaskId.parse("01938f3e-0000-7000-8000-000000000031");
const secondTask = TaskId.parse("01938f3e-0000-7000-8000-000000000032");

function installMemoryStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  });
  return data;
}

function installRefusingStorage() {
  const refuse = () => {
    throw new DOMException("Storage refused", "QuotaExceededError");
  };
  vi.stubGlobal("sessionStorage", {
    getItem: refuse,
    setItem: refuse,
    removeItem: refuse,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("comment draft store", () => {
  test("keeps one draft per task for the signed-in person and removes it when emptied", () => {
    const data = installMemoryStorage();
    keepCommentDraft(ada, firstTask, "First comment");
    keepCommentDraft(ada, secondTask, "Second comment");

    expect(keptCommentDraft(ada, firstTask)).toBe("First comment");
    expect(keptCommentDraft(ada, secondTask)).toBe("Second comment");

    keepCommentDraft(ada, firstTask, "   ");
    expect(keptCommentDraft(ada, firstTask)).toBe("");
    expect(keptCommentDraft(ada, secondTask)).toBe("Second comment");

    keepCommentDraft(ada, secondTask, "");
    expect(keptCommentDraft(ada, secondTask)).toBe("");
    expect(data.size).toBe(0);
  });

  test("deletes the first person's drafts when another person reads or writes", () => {
    const data = installMemoryStorage();
    keepCommentDraft(ada, firstTask, "Ada's note");

    expect(keptCommentDraft(grace, firstTask)).toBe("");
    expect(data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask)).toBe("");

    keepCommentDraft(ada, firstTask, "Ada's second note");
    keepCommentDraft(grace, secondTask, "Grace's note");

    expect(keptCommentDraft(grace, firstTask)).toBe("");
    expect(keptCommentDraft(grace, secondTask)).toBe("Grace's note");
  });

  test("forgets all drafts on sign-out and forgets only another person's drafts when keeping a person", () => {
    const data = installMemoryStorage();
    keepCommentDraft(ada, firstTask, "Keep for Ada");

    forgetCommentDrafts(ada);
    expect(keptCommentDraft(ada, firstTask)).toBe("Keep for Ada");

    forgetCommentDrafts(grace);
    expect(data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask)).toBe("");

    keepCommentDraft(ada, firstTask, "Cleared on sign-out");
    forgetCommentDrafts();
    expect(data.size).toBe(0);
    expect(keptCommentDraft(ada, firstTask)).toBe("");
  });

  test("deletes a sent draft only when storage still holds the sent text", () => {
    const data = installMemoryStorage();
    keepCommentDraft(ada, firstTask, "New text typed after returning");

    forgetSentCommentDraft(ada, firstTask, "Earlier sent text");
    expect(keptCommentDraft(ada, firstTask)).toBe(
      "New text typed after returning",
    );

    forgetSentCommentDraft(ada, firstTask, "New text typed after returning");
    expect(keptCommentDraft(ada, firstTask)).toBe("");
    expect(data.size).toBe(0);
  });

  test("treats unparseable stored data as empty", () => {
    const data = installMemoryStorage();
    data.set("resolay-comment-drafts", "{not json");
    expect(keptCommentDraft(ada, firstTask)).toBe("");
  });

  test("does not throw when storage is refused or sessionStorage is blocked", () => {
    installRefusingStorage();
    expect(() =>
      keepCommentDraft(ada, firstTask, "Still typing"),
    ).not.toThrow();
    expect(keptCommentDraft(ada, firstTask)).toBe("");
    expect(() => forgetCommentDrafts()).not.toThrow();
    expect(() => forgetCommentDrafts(ada)).not.toThrow();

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
