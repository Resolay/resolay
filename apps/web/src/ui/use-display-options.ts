import {
  createViewPreferencesRoute,
  deleteViewPreferencesRoute,
  type ViewPreferences,
  type ViewPreferencesType,
} from "@resolay/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, viewPreferencesQuery } from "../api.ts";
import {
  creating,
  type Display,
  type DisplayView,
  type LocalDisplay,
  personalSave,
  resolveDisplay,
  savable,
  storedDisplay,
  untouched,
} from "../display-options.ts";

const saveDelay = 500;

export type DisplayOptions = {
  view: DisplayView;
  display: Display;
  hasPersonal?: boolean;
  saved: boolean;
  change: (changes: Partial<Display>) => void;
  setAsDefault?: () => void;
  resetToDefault?: () => void;
};

export function useDisplayOptions(
  view: DisplayView,
  forThisVisit: Partial<Display> = {},
): DisplayOptions {
  const queryClient = useQueryClient();
  const query = viewPreferencesQuery(view);
  const { data: records = [] } = useQuery(query);
  const key = JSON.stringify(query.queryKey);
  const [state, setState] = useState({ key, local: untouched, saved: true });
  const local = state.key === key ? state.local : untouched;
  const saved = state.key === key ? state.saved : true;
  const latest = useRef({ key, local: untouched });
  if (latest.current.key !== key) latest.current = { key, local: untouched };
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<{ key: string; run: () => void } | null>(null);
  const queue = useRef(Promise.resolve());

  const stored = () =>
    storedDisplay(queryClient.getQueryData(query.queryKey) ?? []);

  function update(next: LocalDisplay) {
    latest.current = { key, local: next };
    setState((current) => ({ ...current, key, local: next }));
  }

  function enqueue(work: () => Promise<void>) {
    const setSaved = (ok: boolean) =>
      setState((c) => (c.key === key ? { ...c, saved: ok } : c));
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

  const flush = useRef(() => {
    if (pending.current === null) return;
    cancelPending();
    pendingSave.current?.run();
    pendingSave.current = null;
  });
  useEffect(() => {
    if (pendingSave.current && pendingSave.current.key !== key) flush.current();
  }, [key]);
  useEffect(() => () => flush.current(), []);

  const current = storedDisplay(records);
  const display = {
    ...resolveDisplay(view.viewType, current, local),
    ...forThisVisit,
  };

  return {
    view,
    display,
    hasPersonal:
      (local.base === "personal" && current.personal !== null) ||
      Object.keys(local.changes).length > 0,
    saved,
    change(changes) {
      const next = {
        ...latest.current.local,
        changes: { ...latest.current.local.changes, ...changes },
      };
      update(next);
      cancelPending();
      const run = () =>
        enqueue(() =>
          save("user", personalSave(view.viewType, stored(), next)),
        );
      pendingSave.current = { key, run };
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
        update({ ...latest.current.local, base: "personal" });
      });
    },
  };
}
