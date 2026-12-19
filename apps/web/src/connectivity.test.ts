import { describe, expect, test, vi } from "vitest";
import {
  type Connectivity,
  connectivityOf,
  createConnectivity,
  type Evidence,
  evidenceOf,
  type Reach,
  reachAfter,
} from "./connectivity.ts";
import { savedAnswerHeader } from "./offline.ts";

const networkFailure: Evidence = { kind: "network-failure" };
const savedAfterNetworkFailure: Evidence = {
  kind: "saved-answer",
  reason: "network",
};
const savedAfterServerError: Evidence = {
  kind: "saved-answer",
  reason: "server",
};
const browserOnline: Evidence = { kind: "browser-online" };
const answered = (status: number): Evidence => ({
  kind: "network-answer",
  status,
});

const everyReach: Reach[] = [
  "reachable",
  "network-down",
  "server-not-responding",
];

describe("reachAfter", () => {
  test.each(everyReach)(
    "from %s, a request that fails at the network level means the network is down",
    (reach) => {
      expect(reachAfter(reach, networkFailure)).toBe("network-down");
    },
  );

  test.each(everyReach)(
    "from %s, a saved answer served because the worker's fetch failed means the network is down",
    (reach) => {
      expect(reachAfter(reach, savedAfterNetworkFailure)).toBe("network-down");
    },
  );

  test.each(everyReach)(
    "from %s, a saved answer served because the server answered 5xx means the server is not responding",
    (reach) => {
      expect(reachAfter(reach, savedAfterServerError)).toBe(
        "server-not-responding",
      );
    },
  );

  test.each(
    everyReach.flatMap((reach) =>
      [200, 204, 304, 401, 404, 499].map((status) => ({ reach, status })),
    ),
  )(
    "from $reach, a $status answer from the network means the server is reachable",
    ({ reach, status }) => {
      expect(reachAfter(reach, answered(status))).toBe("reachable");
    },
  );

  test.each([500, 503, 599])(
    "a %i answer from the network ends network-down, because the network answered",
    (status) => {
      expect(reachAfter("network-down", answered(status))).toBe("reachable");
    },
  );

  test.each([500, 503, 599])(
    "a %i answer from the network does not end server-not-responding, and does not start it without a saved answer",
    (status) => {
      expect(reachAfter("server-not-responding", answered(status))).toBe(
        "server-not-responding",
      );
      expect(reachAfter("reachable", answered(status))).toBe("reachable");
    },
  );

  test("the browser's online event ends network-down and nothing else", () => {
    expect(reachAfter("network-down", browserOnline)).toBe("reachable");
    expect(reachAfter("server-not-responding", browserOnline)).toBe(
      "server-not-responding",
    );
    expect(reachAfter("reachable", browserOnline)).toBe("reachable");
  });
});

describe("connectivityOf", () => {
  test.each<[boolean, Reach, Connectivity]>([
    [true, "reachable", "online"],
    [true, "network-down", "offline"],
    [true, "server-not-responding", "server-not-responding"],
    [false, "reachable", "offline"],
    [false, "network-down", "offline"],
    [false, "server-not-responding", "offline"],
  ])(
    "with navigator.onLine %s and the server %s, the app is %s, so offline wins over server-not-responding",
    (browserIsOnline, reach, connectivity) => {
      expect(connectivityOf(browserIsOnline, reach)).toBe(connectivity);
    },
  );
});

describe("evidenceOf", () => {
  const marked = (reason: string, status = 200) =>
    new Response(null, { status, headers: { [savedAnswerHeader]: reason } });

  test.each(["network", "server"] as const)(
    "a response the saving worker marked %s is a saved answer for that reason",
    (reason) => {
      expect(
        evidenceOf(marked(reason), { answeredByTheSavingWorker: true }),
      ).toEqual({ kind: "saved-answer", reason });
    },
  );

  test("a marked response on a request the worker does not save is a network answer, so a server cannot fake a fallback", () => {
    expect(
      evidenceOf(marked("network", 503), { answeredByTheSavingWorker: false }),
    ).toEqual(answered(503));
  });

  test("an unmarked response, or one with an unknown reason, is a network answer with its status", () => {
    const fromTheSavingWorker = { answeredByTheSavingWorker: true };
    expect(
      evidenceOf(new Response(null, { status: 404 }), fromTheSavingWorker),
    ).toEqual(answered(404));
    expect(evidenceOf(marked("proxy"), fromTheSavingWorker)).toEqual(
      answered(200),
    );
  });
});

describe("createConnectivity", () => {
  test("the app is offline after a network failure while navigator.onLine stays true, and online again after any answer from the network", () => {
    const connectivity = createConnectivity(() => true);
    expect(connectivity.current()).toBe("online");
    connectivity.observe(networkFailure);
    expect(connectivity.current()).toBe("offline");
    connectivity.observe(answered(404));
    expect(connectivity.current()).toBe("online");
  });

  test("the app is offline while navigator.onLine is false, whatever the requests said", () => {
    let browserIsOnline = true;
    const connectivity = createConnectivity(() => browserIsOnline);
    connectivity.observe(savedAfterServerError);
    expect(connectivity.current()).toBe("server-not-responding");
    browserIsOnline = false;
    expect(connectivity.current()).toBe("offline");
    browserIsOnline = true;
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test("subscribers hear a change once, hear nothing when evidence changes nothing, and nothing after unsubscribing", () => {
    const connectivity = createConnectivity(() => true);
    const notify = vi.fn();
    const unsubscribe = connectivity.subscribe(notify);
    connectivity.observe(answered(200));
    expect(notify).toHaveBeenCalledTimes(0);
    connectivity.observe(savedAfterServerError);
    connectivity.observe(savedAfterServerError);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
    connectivity.observe(answered(200));
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
