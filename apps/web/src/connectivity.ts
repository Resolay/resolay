import {
  isServerError,
  type OfflineRequest,
  offlineRuleFor,
  type SavedAnswerReason,
  savedAnswerReasonOf,
} from "./offline.ts";

export type Connectivity = "online" | "offline" | "server-not-responding";

export type SentRequest = number;

export type Evidence =
  | { kind: "network-failure"; request: SentRequest }
  | { kind: "saved-answer"; reason: SavedAnswerReason; request: SentRequest }
  | { kind: "network-answer"; status: number; request: SentRequest }
  | { kind: "browser-online" };

export function workerSavesTheRequest(
  request: OfflineRequest,
  pageOrigin: string,
): boolean {
  return (
    new URL(request.url).origin === pageOrigin &&
    offlineRuleFor(request) !== null
  );
}

export function evidenceOf(
  response: Response,
  {
    request,
    answeredByTheSavingWorker,
  }: { request: SentRequest; answeredByTheSavingWorker: boolean },
): Evidence {
  const reason = answeredByTheSavingWorker
    ? savedAnswerReasonOf(response)
    : null;
  return reason === null
    ? { kind: "network-answer", status: response.status, request }
    : { kind: "saved-answer", reason, request };
}

export function createConnectivity(browserIsOnline: () => boolean) {
  let requestsSent: SentRequest = 0;
  let losses = 0;
  let networkDown = false;
  let serverNotResponding = false;
  let lastSentBeforeTheNetworkAnswered: SentRequest = 0;
  let lastSentBeforeTheServerAnswered: SentRequest = 0;
  const subscribers = new Set<() => void>();

  const apply = (evidence: Evidence): void => {
    switch (evidence.kind) {
      case "network-failure":
        if (evidence.request > lastSentBeforeTheNetworkAnswered) {
          networkDown = true;
        }
        return;
      case "saved-answer":
        if (evidence.reason === "network") {
          apply({ kind: "network-failure", request: evidence.request });
        } else if (evidence.request > lastSentBeforeTheServerAnswered) {
          serverNotResponding = true;
        }
        return;
      case "network-answer":
        networkDown = false;
        lastSentBeforeTheNetworkAnswered = Math.max(
          lastSentBeforeTheNetworkAnswered,
          evidence.request,
        );
        if (!isServerError(evidence.status)) {
          serverNotResponding = false;
          lastSentBeforeTheServerAnswered = Math.max(
            lastSentBeforeTheServerAnswered,
            evidence.request,
          );
        }
        return;
      case "browser-online":
        networkDown = false;
        lastSentBeforeTheNetworkAnswered = requestsSent;
    }
  };

  return {
    current: (): Connectivity => {
      if (!browserIsOnline() || networkDown) return "offline";
      return serverNotResponding ? "server-not-responding" : "online";
    },
    requestSent: (): SentRequest => {
      requestsSent += 1;
      return requestsSent;
    },
    losses: () => losses,
    observe: (evidence: Evidence): void => {
      if (/^(network-failure|saved-answer)$/.test(evidence.kind)) losses += 1;
      const before = [networkDown, serverNotResponding];
      apply(evidence);
      if (before[0] === networkDown && before[1] === serverNotResponding) {
        return;
      }
      for (const notify of subscribers) notify();
    },
    subscribe: (notify: () => void): (() => void) => {
      subscribers.add(notify);
      return () => subscribers.delete(notify);
    },
  };
}

export const connectivity = createConnectivity(() => navigator.onLine);
