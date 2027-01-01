import { describe, expect, test, vi } from "vitest";
import {
  type Connectivity,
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
const answered = (status: number, request: SentRequest): Evidence => ({
  kind: "network-answer",
  status,
  request,
});

function browserOnlineConnectivity() {
  return createConnectivity(() => true);
}

type Sent = [SentRequest, SentRequest, SentRequest];
type Step = (send: () => SentRequest, sent: Sent) => Evidence;
type Observed = [Step[], Connectivity];

const fresh =
  (evidence: (request: SentRequest) => Evidence): Step =>
  (send) =>
    evidence(send());
const first =
  (evidence: (request: SentRequest) => Evidence): Step =>
  (_, [request]) =>
    evidence(request);
const second =
  (evidence: (request: SentRequest) => Evidence): Step =>
  (_, [, request]) =>
    evidence(request);
const third =
  (evidence: (request: SentRequest) => Evidence): Step =>
  (_, [, , request]) =>
    evidence(request);
const answer = (status: number) => (request: SentRequest) =>
  answered(status, request);
const online: Step = () => browserOnline;

const failures = [
  ["a network failure", networkFailure],
  ["a saved answer after a network failure", savedAfterNetworkFailure],
] as const;

const sequences: [string, ...Observed[]][] = [
  ...[
    ["a request that fails at the network level", networkFailure] as const,
    [
      "a saved answer served because the worker's request failed",
      savedAfterNetworkFailure,
    ] as const,
  ].map(([name, evidence]): [string, ...Observed[]] => [
    `${name} makes the app offline while navigator.onLine stays true`,
    [[], "online"],
    [[fresh(evidence)], "offline"],
  ]),
  ...[200, 304, 401, 404, 500, 503, 599].map(
    (status): [string, ...Observed[]] => [
      `a ${status} answer from the network ends offline, because the network answered`,
      [[fresh(networkFailure), fresh(answer(status))], "online"],
    ],
  ),
  [
    "the browser's online event ends offline",
    [[fresh(networkFailure), online], "online"],
  ],
  [
    "a saved answer served because the server answered 5xx does not end offline",
    [[fresh(networkFailure), fresh(savedAfterServerError)], "offline"],
    [[online], "server-not-responding"],
  ],
  [
    "a saved answer served because the server answered 5xx starts server-not-responding",
    [[fresh(savedAfterServerError)], "server-not-responding"],
  ],
  ...[200, 204, 304, 401, 404, 499].map((status): [string, ...Observed[]] => [
    `a ${status} answer from the network ends server-not-responding`,
    [[fresh(savedAfterServerError), fresh(answer(status))], "online"],
  ]),
  ...[500, 503, 599].map((status): [string, ...Observed[]] => [
    `a ${status} answer from the network neither ends nor starts server-not-responding`,
    [[fresh(answer(status))], "online"],
    [
      [fresh(savedAfterServerError), fresh(answer(status))],
      "server-not-responding",
    ],
  ]),
  [
    "a network failure hides server-not-responding behind offline without ending it, so it shows again after the online event",
    [[fresh(savedAfterServerError), fresh(networkFailure)], "offline"],
    [[online], "server-not-responding"],
  ],
  [
    "a 5xx answer from the network after a network failure shows server-not-responding again, because only the network recovered",
    [
      [fresh(savedAfterServerError), fresh(networkFailure), fresh(answer(503))],
      "server-not-responding",
    ],
  ],
  ...failures.map(([name, evidence]): [string, ...Observed[]] => [
    `${name} that arrives after a later request got a network answer does not make the app offline`,
    [[fresh(answer(200)), first(evidence)], "online"],
  ]),
  ...failures.map(([name, evidence]): [string, ...Observed[]] => [
    `${name} that arrives after the online event does not undo it`,
    [[fresh(networkFailure), online, first(evidence)], "online"],
  ]),
  [
    "a saved answer after a 5xx that arrives after a later request got a non-5xx answer does not start server-not-responding",
    [[fresh(answer(200)), first(savedAfterServerError)], "online"],
  ],
  [
    "a saved answer after a 5xx still counts after the online event or a 5xx answer, because neither shows the server recovered",
    [
      [online, fresh(answer(503)), first(savedAfterServerError)],
      "server-not-responding",
    ],
  ],
  [
    "a failure of a request sent after the recovery counts",
    [[fresh(answer(200)), fresh(networkFailure)], "offline"],
  ],
  ...[
    ["fails at the network level", networkFailure] as const,
    [
      "gets a saved answer after a network failure",
      savedAfterNetworkFailure,
    ] as const,
  ].map(([name, failure]): [string, ...Observed[]] => [
    `the later of two requests ${name}, then the earlier one answers: the app is online, because the network answered last`,
    [[second(failure), first(answer(200))], "online"],
  ]),
  [
    "the earlier of two requests gets a non-5xx answer, then the later one gets a saved answer after a 5xx: the server is not responding",
    [
      [first(answer(200)), second(savedAfterServerError)],
      "server-not-responding",
    ],
  ],
  [
    "the later of two requests gets a saved answer after a 5xx, then the earlier one gets a non-5xx answer: the app is online",
    [[second(savedAfterServerError), first(answer(200))], "online"],
  ],
  [
    "an answer to an earlier request never moves a recovery back, so a failure sent before the latest answer stays ignored",
    [
      [
        third(answer(200)),
        first(answer(200)),
        second(networkFailure),
        second(savedAfterServerError),
      ],
      "online",
    ],
  ],
];

describe("evidence in sequence", () => {
  test.each(sequences)("%s", (_, ...observed) => {
    const connectivity = browserOnlineConnectivity();
    const sent: Sent = [
      connectivity.requestSent(),
      connectivity.requestSent(),
      connectivity.requestSent(),
    ];
    for (const [steps, state] of observed) {
      for (const step of steps) {
        connectivity.observe(step(connectivity.requestSent, sent));
      }
      expect(connectivity.current()).toBe(state);
    }
  });
});

describe("the browser's own offline flag", () => {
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

describe("two requests in flight, whichever finishes first", () => {
  function twoSent() {
    const connectivity = browserOnlineConnectivity();
    const earlier = connectivity.requestSent();
    const later = connectivity.requestSent();
    return { connectivity, earlier, later };
  }

  test.each([
    ["fails at the network level", networkFailure],
    ["gets a saved answer after a network failure", savedAfterNetworkFailure],
  ])(
    "the earlier one answers, then the later one %s: the app is offline, because the answer says nothing about a request sent after it",
    (_, failure) => {
      const { connectivity, earlier, later } = twoSent();
      connectivity.observe(answered(200, earlier));
      connectivity.observe(failure(later));
      expect(connectivity.current()).toBe("offline");
    },
  );
});

describe("subscribers", () => {
  test("hear a change once, hear nothing when evidence changes nothing, and nothing after unsubscribing", () => {
    const connectivity = browserOnlineConnectivity();
    const notify = vi.fn();
    const unsubscribe = connectivity.subscribe(notify);
    connectivity.observe(answered(200, connectivity.requestSent()));
    expect(notify).toHaveBeenCalledTimes(0);
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    connectivity.observe(savedAfterServerError(connectivity.requestSent()));
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
    connectivity.observe(answered(200, connectivity.requestSent()));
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
    ).toEqual(answered(503, request));
  });

  test("an unmarked response, or one with an unknown reason, is a network answer with its status", () => {
    const fromTheSavingWorker = { request, answeredByTheSavingWorker: true };
    expect(
      evidenceOf(new Response(null, { status: 404 }), fromTheSavingWorker),
    ).toEqual(answered(404, request));
    expect(evidenceOf(marked("proxy"), fromTheSavingWorker)).toEqual(
      answered(200, request),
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
