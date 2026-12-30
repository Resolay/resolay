import {
  createViewPreferencesRoute,
  deleteViewPreferencesRoute,
  type ViewPreferences,
  type ViewPreferencesType,
} from "@resolay/schema";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, viewPreferencesQuery } from "../api.ts";
import {
  creating,
  type Display,
  type DisplayView,
  type LocalDisplay,
  layoutChange,
  layoutFor,
  personalSave,
  resolveDisplay,
  type ShownLayout,
  savable,
  storedDisplay,
  untouched,
} from "../display-options.ts";

const phone = window.matchMedia("(width < 48rem)");
const phoneLayouts = new Map<string, ShownLayout>();
const subscribe = (notify: () => void) => {
  phone.addEventListener("change", notify);
  return () => phone.removeEventListener("change", notify);
};

export function useListLayout(key: string) {
  const narrow = useSyncExternalStore(subscribe, () => phone.matches);
  const [, redraw] = useState(0);
  return {
    display(stored: Display, linked: boolean, fallback = true) {
      const choice = phoneLayouts.get(key);
      const shown = layoutFor(narrow && (fallback || !!choice), linked, choice);
      return shown ? { ...stored, ...layoutChange(shown, stored) } : stored;
    },
    choose({ layout, showTimeline }: Partial<Display>) {
      if (!narrow || layout === undefined) return false;
      phoneLayouts.set(key, showTimeline ? "timeline" : layout);
      redraw((before) => before + 1);
      return true;
    },
  };
}

const saveDelay = 500;

export type DisplayOptions = {
  view: DisplayView;
  display: Display;
  hasPersonal?: boolean;
  saved: boolean;
  change: (changes: Partial<Display>) => void;
  setAsDefault?: () => void;
  saveForEveryone?: () => void;
  saveAsNew?: () => void;
  resetToDefault?: () => void;
};

export function useDisplayOptions(
  view: DisplayView,
  forThisVisit: Partial<Display> = {},
): DisplayOptions & { shared: Display; chosen: Display } {
  const layout = useListLayout(JSON.stringify(view));
  const queryClient = useQueryClient();
  const query = viewPreferencesQuery(view);
  const { data: records } = useSuspenseQuery(query);
  const [local, setLocal] = useState(untouched);
  const [saved, setSaved] = useState(true);
  const latest = useRef(local);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queue = useRef(Promise.resolve());

  const stored = () =>
    storedDisplay(queryClient.getQueryData(query.queryKey) ?? []);

  function update(next: LocalDisplay) {
    latest.current = next;
    setLocal(next);
  }

  function enqueue(work: () => Promise<void>) {
    queue.current = queue.current.then(work).then(
      () => {
        setSaved(true);
        void queryClient.invalidateQueries({ queryKey: query.queryKey });
      },
      () => setSaved(false),
    );
  }

  function cancelPending() {
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
  }

  async function save(
    type: ViewPreferencesType,
    preferences: Partial<Display>,
  ) {
    const record = await api.request(createViewPreferencesRoute, {
      body: creating(view, type, preferences),
    });
    queryClient.setQueryData(
      query.queryKey,
      (records: ViewPreferences[] = []) => [
        ...records.filter((each) => each.type !== record.type),
        record,
      ],
    );
  }

  const flush = useRef(() => {});
  flush.current = () => {
    if (pending.current === null) return;
    cancelPending();
    enqueue(() =>
      save("user", personalSave(view.viewType, stored(), latest.current)),
    );
  };
  useEffect(() => {
    const savePending = () => flush.current();
    window.addEventListener("beforeunload", savePending);
    window.addEventListener("pagehide", savePending);
    return () => {
      window.removeEventListener("beforeunload", savePending);
      window.removeEventListener("pagehide", savePending);
      savePending();
    };
  }, []);

  const current = storedDisplay(records);
  const display = {
    ...resolveDisplay(view.viewType, current, local),
    ...forThisVisit,
  };

  return {
    view,
    display: layout.display(display, forThisVisit.layout !== undefined),
    shared: resolveDisplay(view.viewType, current, {
      base: "shared",
      changes: {},
    }),
    chosen: layout.display(display, forThisVisit.layout !== undefined, false),
    hasPersonal:
      (local.base === "personal" && current.personal !== null) ||
      Object.keys(local.changes).length > 0,
    saved,
    change(changes) {
      if (layout.choose(changes)) return;
      update({
        ...latest.current,
        changes: { ...latest.current.changes, ...changes },
      });
      cancelPending();
      pending.current = setTimeout(() => flush.current(), saveDelay);
    },
    setAsDefault() {
      const options = savable(view.viewType, display);
      enqueue(() => save("workspace", options));
    },
    resetToDefault() {
      cancelPending();
      update({ base: "shared", changes: {} });
      enqueue(async () => {
        const { personal } = stored();
        if (personal !== null) {
          await api.request(deleteViewPreferencesRoute, {
            params: { id: personal.id },
          });
        }
        queryClient.setQueryData(
          query.queryKey,
          (records: ViewPreferences[] = []) =>
            records.filter((record) => record.type !== "user"),
        );
        update({ ...latest.current, base: "personal" });
      });
    },
  };
}
