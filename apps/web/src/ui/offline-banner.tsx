import { offlineMessage } from "../api.ts";
import { useOnline } from "./use-online.ts";

export function OfflineBanner() {
  const online = useOnline();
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
