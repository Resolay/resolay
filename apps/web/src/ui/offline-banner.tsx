import type { ReactNode } from "react";
import { serverNotRespondingMessage } from "../api.ts";
import type { Connectivity } from "../connectivity.ts";
import { useConnectivity } from "./use-online.ts";

export function Banner({ children }: { children: ReactNode }) {
  return (
    <p className="border-line border-b bg-hover px-3 py-1 text-center text-[13px] text-ink-muted">
      {children}
    </p>
  );
}

const bannerText: Record<Connectivity, string | null> = {
  online: null,
  offline: "You're offline. Showing saved data.",
  "server-not-responding": serverNotRespondingMessage,
};

export function OfflineBanner() {
  const text = bannerText[useConnectivity()];
  return (
    <div role="status">{text === null ? null : <Banner>{text}</Banner>}</div>
  );
}
