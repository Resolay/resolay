import { useSyncExternalStore } from "react";
import { offlineMessage } from "../api.ts";

function onConnectivityChange(notify: () => void): () => void {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
}

export function OfflineBanner() {
  const online = useSyncExternalStore(
    onConnectivityChange,
    () => navigator.onLine,
  );
  return (
    <div role="status">
      {online ? null : (
        <p className="border-line border-b bg-hover px-3 py-1 text-center text-[13px] text-ink-muted">
          {offlineMessage}
        </p>
      )}
    </div>
  );
}
