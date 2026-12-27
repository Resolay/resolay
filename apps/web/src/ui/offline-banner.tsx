import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { serverNotRespondingMessage } from "../api.ts";
import type { Connectivity } from "../connectivity.ts";
import { textsStored, useUnsent } from "../unsent.ts";
import { DraftWarning } from "./form-alert.tsx";
import { useConnectivity } from "./use-online.ts";

export function Banner({ children }: { children: ReactNode }) {
  return (
    <div className="border-line border-b bg-hover px-3 py-1 text-center text-[13px] text-ink-muted">
      {children}
    </div>
  );
}

const bannerText: Record<Connectivity, string | null> = {
  online: null,
  offline: "You're offline. Showing saved data.",
  "server-not-responding": serverNotRespondingMessage,
};

export function OfflineBanner() {
  const all = useUnsent();
  const unsent = all.filter(({ state }) => state);
  const stopped = unsent.filter(({ state }) => state === "stopped").length;
  const waiting = unsent.length - stopped;
  const text = [
    bannerText[useConnectivity()],
    waiting &&
      `${waiting} change${waiting === 1 ? " is" : "s are"} waiting for the connection.`,
    stopped &&
      `${stopped} change${stopped === 1 ? " needs" : "s need"} your decision.`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div role="status">
      <DraftWarning saved={textsStored || all.length === 0} />
      {text && (
        <Banner>
          {unsent.length === 0 ? (
            text
          ) : (
            <details>
              <summary className="cursor-pointer">{text}</summary>
              <ul>
                {unsent.map(({ id, identifier, kind, text }, index) => (
                  <li key={id}>
                    <Link
                      to="/tasks/$identifier"
                      params={{ identifier }}
                      hash={`unsent-${id}`}
                      className="block truncate font-medium text-ink underline"
                    >
                      {unsent.length > 1 && `${index + 1}. `}
                      {identifier} {kind} ·{" "}
                      {text.trim().split(/\s+/, 8).join(" ")}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </Banner>
      )}
    </div>
  );
}
