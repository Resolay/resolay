import type { TaskSort } from "@resolay/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { handOverTeam } from "../api.ts";

export function useOfflineTeam(
  view: Parameters<typeof handOverTeam>[1],
  sort: TaskSort,
  whole: boolean,
): void {
  const client = useQueryClient();
  const { project, viewType } = view;
  useEffect(() => {
    if (!whole) return;
    const handOver = () => handOverTeam(client, { project, viewType }, sort);
    const onHide = () => document.hidden && handOver();
    handOver();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      handOver();
    };
  }, [client, project, viewType, sort, whole]);
}
