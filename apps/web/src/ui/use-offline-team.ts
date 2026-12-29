import type { ListedTask, TaskSort } from "@resolay/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { handOverTeam } from "../api.ts";

export function useOfflineTeam(
  view: Parameters<typeof handOverTeam>[1],
  sort: TaskSort,
  rows: readonly ListedTask[] | undefined,
): void {
  const client = useQueryClient();
  const { project, viewType } = view;
  const handOver = useCallback(
    () => handOverTeam(client, { project, viewType }, sort),
    [client, project, viewType, sort],
  );
  const whole = rows !== undefined;
  useEffect(() => {
    if (rows) handOver();
  }, [handOver, rows]);
  useEffect(() => {
    if (!whole) return;
    const onHide = () => document.hidden && handOver();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      handOver();
    };
  }, [handOver, whole]);
}
