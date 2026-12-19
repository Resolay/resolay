import { describe, expect, test, vi } from "vitest";
import {
  createConnectivity,
  type Evidence,
  evidenceOf,
  type SentRequest,
  workerSavesTheRequest,
} from "./connectivity.ts";
import { savedAnswerHeader } from "./offline.ts";

const networkFailure = (request: SentRequest): Evidence => ({
  kind: "network-failure",
  request,
});
const savedAfterNetworkFailure = (request: SentRequest): Evidence => ({
  kind: "saved-answer",
  reason: "network",
  request,
});
const savedAfterServerError = (request: SentRequest): Evidence => ({
  kind: "saved-answer",
  reason: "server",
  request,
});
const browserOnline: Evidence = { kind: "browser-online" };
const answered = (status: number): Evidence => ({
  kind: "network-answer",
  status,
});

function browserOnlineConnectivity() {
  return createConnectivity(() => true);
}

describe("network down", () => {
  test.each([
    ["a request that fails at the network level", networkFailure],
    [
      "a saved answer served because the worker's request failed",
      savedAfterNetworkFailure,
    ],
  ])(
    "%s makes the app offline while navigator.onLine stays true",
    (_, evidence) => {
      const connectivity = browserOnlineConnectivity();
      expect(connectivity.current()).toBe("online");
      connectivity.observe(evidence(connectivity.requestSent()));
      expect(connectivity.current()).toBe("offline");
    },
  );

  test.each([200, 304, 401, 404, 500, 503, 599])(
    "a %i answer from the network ends it, because the network answered",
    (status) => {
      const connectivity = browserOnlineConnectivity();
      connectivity.observe(networkFailure(connectivity.requestSent()));
      connectivity.observe(answered(status));
      expect(connectivity.current()).toBe("online");
    },
  );

  test("the browser's online event ends it", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.observe(networkFailure(connectivity.requestSent()));
    connectivity.observe(browserOnline);
    expect(connectivity.current()).toBe("online");
  });

  test("a saved answer served because the server answered 5xx does not end it", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.observe(networkFailure(connectivity.requestSent()));
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    expect(connectivity.current()).toBe("offline");
    connectivity.observe(browserOnline);
    expect(connectivity.current()).toBe("server-not-responding");
  });
});

describe("server not responding", () => {
  test("a saved answer served because the server answered 5xx starts it", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test.each([200, 204, 304, 401, 404, 499])(
    "a %i answer from the network ends it",
    (status) => {
      const connectivity = browserOnlineConnectivity();
      connectivity.observe(savedAfterServerError(connectivity.requestSent()));
      connectivity.observe(answered(status));
      expect(connectivity.current()).toBe("online");
    },
  );

  test.each([500, 503, 599])(
    "a %i answer from the network neither ends it nor starts it",
    (status) => {
      const connectivity = browserOnlineConnectivity();
      connectivity.observe(answered(status));
      expect(connectivity.current()).toBe("online");
      connectivity.observe(savedAfterServerError(connectivity.requestSent()));
      connectivity.observe(answered(status));
      expect(connectivity.current()).toBe("server-not-responding");
    },
  );

  test("a network failure hides it behind offline without ending it, so it shows again after the online event", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    connectivity.observe(networkFailure(connectivity.requestSent()));
    expect(connectivity.current()).toBe("offline");
    connectivity.observe(browserOnline);
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test("a 5xx answer from the network after a network failure shows it again, because only the network recovered", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    connectivity.observe(networkFailure(connectivity.requestSent()));
    connectivity.observe(answered(503));
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test("the app is offline while navigator.onLine is false, and shows it again once the browser is back online", () => {
    let browserIsOnline = true;
    const connectivity = createConnectivity(() => browserIsOnline);
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    browserIsOnline = false;
    expect(connectivity.current()).toBe("offline");
    browserIsOnline = true;
    expect(connectivity.current()).toBe("server-not-responding");
  });
});

describe("evidence from a request sent before a recovery", () => {
  test.each([
    ["a network failure", networkFailure],
    ["a saved answer after a network failure", savedAfterNetworkFailure],
  ])(
    "%s that arrives after a later request got a network answer does not make the app offline",
    (_, evidence) => {
      const connectivity = browserOnlineConnectivity();
      const slow = connectivity.requestSent();
      connectivity.requestSent();
      connectivity.observe(answered(200));
      connectivity.observe(evidence(slow));
      expect(connectivity.current()).toBe("online");
    },
  );

  test.each([
    ["a network failure", networkFailure],
    ["a saved answer after a network failure", savedAfterNetworkFailure],
  ])(
    "%s that arrives after the online event does not undo it",
    (_, evidence) => {
      const connectivity = browserOnlineConnectivity();
      const slow = connectivity.requestSent();
      connectivity.observe(networkFailure(connectivity.requestSent()));
      connectivity.observe(browserOnline);
      connectivity.observe(evidence(slow));
      expect(connectivity.current()).toBe("online");
    },
  );

  test("a saved answer after a 5xx that arrives after a later request got a non-5xx answer does not start server-not-responding", () => {
    const connectivity = browserOnlineConnectivity();
    const slow = connectivity.requestSent();
    connectivity.requestSent();
    connectivity.observe(answered(200));
    connectivity.observe(savedAfterServerError(slow));
    expect(connectivity.current()).toBe("online");
  });

  test("a saved answer after a 5xx still counts after the online event or a 5xx answer, because neither shows the server recovered", () => {
    const connectivity = browserOnlineConnectivity();
    const slow = connectivity.requestSent();
    connectivity.observe(browserOnline);
    connectivity.observe(answered(503));
    connectivity.observe(savedAfterServerError(slow));
    expect(connectivity.current()).toBe("server-not-responding");
  });

  test("a failure of a request sent after the recovery counts", () => {
    const connectivity = browserOnlineConnectivity();
    connectivity.requestSent();
    connectivity.observe(answered(200));
    connectivity.observe(networkFailure(connectivity.requestSent()));
    expect(connectivity.current()).toBe("offline");
  });
});

describe("subscribers", () => {
  test("hear a change once, hear nothing when evidence changes nothing, and nothing after unsubscribing", () => {
    const connectivity = browserOnlineConnectivity();
    const notify = vi.fn();
    const unsubscribe = connectivity.subscribe(notify);
    connectivity.observe(answered(200));
    expect(notify).toHaveBeenCalledTimes(0);
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
    connectivity.observe(answered(200));
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe("evidenceOf", () => {
  const request: SentRequest = 7;
  const marked = (reason: string, status = 200) =>
    new Response(null, { status, headers: { [savedAnswerHeader]: reason } });

  test.each(["network", "server"] as const)(
    "a response the saving worker marked %s is a saved answer for that reason, tied to its request",
    (reason) => {
      expect(
        evidenceOf(marked(reason), {
          request,
          answeredByTheSavingWorker: true,
        }),
      ).toEqual({ kind: "saved-answer", reason, request });
    },
  );

  test("a marked response on a request the worker does not save is a network answer, so a server cannot fake a fallback", () => {
    expect(
      evidenceOf(marked("network", 503), {
        request,
        answeredByTheSavingWorker: false,
      }),
    ).toEqual(answered(503));
  });

  test("an unmarked response, or one with an unknown reason, is a network answer with its status", () => {
    const fromTheSavingWorker = { request, answeredByTheSavingWorker: true };
    expect(
      evidenceOf(new Response(null, { status: 404 }), fromTheSavingWorker),
    ).toEqual(answered(404));
    expect(evidenceOf(marked("proxy"), fromTheSavingWorker)).toEqual(
      answered(200),
    );
  });
});

describe("workerSavesTheRequest", () => {
  const origin = "https://resolay.example.test";
  const get = (url: string, headers: HeadersInit = {}) => ({
    method: "GET",
    url,
    headers: new Headers(headers),
  });

  test("a GET of a saved route on the page's origin is saved", () => {
    expect(workerSavesTheRequest(get(`${origin}/api/v1/me`), origin)).toBe(
      true,
    );
  });

  test("the same route on another origin is not, because the worker leaves other origins alone", () => {
    expect(
      workerSavesTheRequest(
        get("https://other.example.test/api/v1/me"),
        origin,
      ),
    ).toBe(false);
  });

  test("a write, a request with an authorization header, and a route that is not saved are not", () => {
    expect(
      workerSavesTheRequest(
        { ...get(`${origin}/api/v1/me`), method: "PATCH" },
        origin,
      ),
    ).toBe(false);
    expect(
      workerSavesTheRequest(
        get(`${origin}/api/v1/me`, { authorization: "Bearer token" }),
        origin,
      ),
    ).toBe(false);
    expect(
      workerSavesTheRequest(get(`${origin}/api/v1/me/tokens`), origin),
    ).toBe(false);
  });
});
