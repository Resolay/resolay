import {
  isServerError,
  type SavedAnswerReason,
  savedAnswerReasonOf,
} from "./offline.ts";

export type Connectivity = "online" | "offline" | "server-not-responding";

export type Reach = "reachable" | "network-down" | "server-not-responding";

export type Evidence =
  | { kind: "network-failure" }
  | { kind: "saved-answer"; reason: SavedAnswerReason }
  | { kind: "network-answer"; status: number }
  | { kind: "browser-online" };

export function reachAfter(reach: Reach, evidence: Evidence): Reach {
  switch (evidence.kind) {
    case "network-failure":
      return "network-down";
    case "saved-answer":
      return evidence.reason === "network"
        ? "network-down"
        : "server-not-responding";
    case "network-answer":
      if (!isServerError(evidence.status)) return "reachable";
      return reach === "network-down" ? "reachable" : reach;
    case "browser-online":
      return reach === "network-down" ? "reachable" : reach;
  }
}

export function connectivityOf(
  browserIsOnline: boolean,
  reach: Reach,
): Connectivity {
  if (!browserIsOnline || reach === "network-down") return "offline";
  return reach === "reachable" ? "online" : "server-not-responding";
}

export function evidenceOf(
  response: Response,
  { answeredByTheSavingWorker }: { answeredByTheSavingWorker: boolean },
): Evidence {
  const reason = answeredByTheSavingWorker
    ? savedAnswerReasonOf(response)
    : null;
  return reason === null
    ? { kind: "network-answer", status: response.status }
    : { kind: "saved-answer", reason };
}

export type ConnectivityStore = {
  current: () => Connectivity;
  observe: (evidence: Evidence) => void;
  subscribe: (notify: () => void) => () => void;
};

export function createConnectivity(
  browserIsOnline: () => boolean,
): ConnectivityStore {
  let reach: Reach = "reachable";
  const subscribers = new Set<() => void>();
  return {
    current: () => connectivityOf(browserIsOnline(), reach),
    observe: (evidence) => {
      const next = reachAfter(reach, evidence);
      if (next === reach) return;
      reach = next;
      for (const notify of subscribers) notify();
    },
    subscribe: (notify) => {
      subscribers.add(notify);
      return () => subscribers.delete(notify);
    },
  };
}

export const connectivity = createConnectivity(() => navigator.onLine);
