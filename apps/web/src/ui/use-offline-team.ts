import type { TaskSort } from "@resolay/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { handOverTeam } from "../api.ts";

export function useOfflineTeam(
  view: Parameters<typeof handOverTeam>[1],
  sort: TaskSort,
  overLimit: boolean | undefined,
): void {
  const client = useQueryClient();
  const { project, viewType } = view;
  const whole = overLimit !== undefined;
  useEffect(() => {
    if (overLimit !== undefined)
      handOverTeam(client, { project, viewType }, sort);
  }, [client, project, viewType, sort, overLimit]);
  useEffect(() => {
    if (!whole) return;
    const handOver = () => handOverTeam(client, { project, viewType }, sort);
    const onHide = () => document.hidden && handOver();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      handOver();
    };
  }, [client, project, viewType, sort, whole]);
}
