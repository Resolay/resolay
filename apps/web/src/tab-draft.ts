type Stored<T> = { userId: string; drafts: T };

export type TabDraftStore<T> = {
  read(userId: string): T | undefined;
  write(userId: string, value: T | undefined): boolean;
  forget(keepForUserId?: string): void;
};

export function createTabDraftStore<T>(
  key: string,
  fallback = false,
): TabDraftStore<T> {
  let memory: Stored<T> | undefined;

  function readRaw(): Stored<T> | null {
    if (memory) return memory;
    try {
      const raw = globalThis.sessionStorage?.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<Stored<T>> | null;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.userId !== "string" ||
        !("drafts" in parsed)
      )
        return null;
      return parsed as Stored<T>;
    } catch {
      return null;
    }
  }

  function clear(): boolean {
    memory = undefined;
    try {
      globalThis.sessionStorage?.removeItem(key);
    } catch {}
    return true;
  }

  return {
    read(userId) {
      const stored = readRaw();
      if (stored?.userId === userId) return stored.drafts;
      if (stored) clear();
      return undefined;
    },
    write(userId, value) {
      if (value === undefined) return clear();
      const next: Stored<T> = { userId, drafts: value };
      try {
        if (globalThis.sessionStorage) {
          globalThis.sessionStorage.setItem(key, JSON.stringify(next));
          memory = undefined;
          return true;
        }
      } catch {
        if (!fallback) return false;
        clear();
      }
      if (fallback) memory = next;
      return false;
    },
    forget(keepForUserId) {
      if (!keepForUserId || readRaw()?.userId !== keepForUserId) clear();
    },
  };
}
