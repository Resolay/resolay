import { ActorId, CommentId, TaskId } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  forgetCommentDrafts,
  keepCommentDraft,
  keptCommentDraft,
  keptDetail,
  keptTaskDrafts,
  restoreCommentDraft,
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

  test("keeps a reply apart from the new comment and from other threads, and lists what one task has", () => {
    installMemoryStorage();
    const [first, second] = [41, 42].map((end) =>
      CommentId.parse(`01938f3e-0000-7000-8000-0000000000${end}`),
    ) as [CommentId, CommentId];
    keepCommentDraft(ada, `${firstTask}/${first}`, "A reply");
    keepCommentDraft(ada, secondTask, "Elsewhere");

    expect(keptCommentDraft(ada, `${firstTask}/${first}`)).toBe("A reply");
    expect(keptCommentDraft(ada, `${firstTask}/${second}`)).toBe("");
    expect(keptCommentDraft(ada, firstTask)).toBe("");
    expect(keptTaskDrafts(ada, firstTask)).toEqual([
      [`${firstTask}/${first}`, "A reply"],
    ]);
    expect(keptTaskDrafts(grace, firstTask)).toEqual([]);
  });

  test("reads the recipient of a hand-off note that an earlier version stored", () => {
    const data = installMemoryStorage();
    const slot = `${firstTask}/to` as const;
    const drafts = { [slot]: "Yours", [`recipient/${slot}`]: grace };
    data.set("resolay-comment-drafts", JSON.stringify({ userId: ada, drafts }));

    expect(keptCommentDraft(ada, slot)).toBe("Yours");
    expect(keptDetail(ada, slot)).toBe(grace);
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

  test("restores a failed send only when storage has no newer draft for that task", () => {
    installMemoryStorage();
    restoreCommentDraft(ada, firstTask, "Failed send");
    expect(keptCommentDraft(ada, firstTask)).toBe("Failed send");

    keepCommentDraft(ada, firstTask, "Newer text");
    restoreCommentDraft(ada, firstTask, "Earlier failed send");
    expect(keptCommentDraft(ada, firstTask)).toBe("Newer text");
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

  test("reads sessionStorage once across many comment draft lookups on a page", () => {
    const data = installMemoryStorage();
    data.set(
      "resolay-comment-drafts",
      JSON.stringify({ userId: ada, drafts: { [firstTask]: "Saved" } }),
    );
    const spy = vi.spyOn(globalThis.sessionStorage, "getItem");
    forgetCommentDrafts(ada);
    for (let index = 0; index < 300; index++) {
      const id = CommentId.parse(
        `01938f3e-0000-7000-8000-${String(index).padStart(12, "0")}`,
      );
      keptCommentDraft(ada, `${firstTask}/${id}`);
      keptCommentDraft(ada, `${firstTask}/${id}/edit`);
    }
    expect(keptCommentDraft(ada, firstTask)).toBe("Saved");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
