import { useSyncExternalStore } from "react";
import { type Connectivity, connectivity } from "../connectivity.ts";

export function onConnectivityChange(notify: () => void): () => void {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  const unsubscribe = connectivity.subscribe(notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
    unsubscribe();
  };
}

export function useConnectivity(): Connectivity {
  return useSyncExternalStore(
    onConnectivityChange,
    connectivity.current,
    () => "online",
  );
}

export function useOnline(): boolean {
  return useConnectivity() !== "offline";
}
