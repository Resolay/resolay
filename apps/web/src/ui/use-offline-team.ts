import type { TaskSort } from "@resolay/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { handOverTeam } from "../api.ts";

export function useOfflineTeam(
  view: Parameters<typeof handOverTeam>[1],
  sort: TaskSort,
  whole: boolean,
): void {
  const client = useQueryClient();
  const handOver = useEffectEvent(() => handOverTeam(client, view, sort));
  useEffect(() => {
    if (!whole) return;
    const onHide = () => document.hidden && handOver();
    handOver();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      handOver();
    };
  }, [whole]);
}
