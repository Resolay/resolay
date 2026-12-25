import { useSyncExternalStore } from "react";
import { offlineMessage } from "../api.ts";
import { type Connectivity, connectivity } from "../connectivity.ts";

function onConnectivityChange(notify: () => void): () => void {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  const unsubscribe = connectivity.subscribe(notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
    unsubscribe();
  };
}

export function resendWhenConnected(error: Error, send: () => void): Error {
  if (error.message !== offlineMessage) return error;
  const stop = onConnectivityChange(() => {
    if (connectivity.current() === "offline") return;
    stop();
    send();
  });
  if (connectivity.current() !== "offline") setTimeout(send, 1000);
  return new Error("Not saved yet. It is saved when you are back online.");
}

export function useConnectivity(): Connectivity {
  return useSyncExternalStore(onConnectivityChange, connectivity.current);
}

export function useOnline(): boolean {
  return useConnectivity() !== "offline";
}
