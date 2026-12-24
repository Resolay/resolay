type Secret = "old" | "new";
type Client = "first" | "second";
type Request = {
  secret: Secret;
  step: "sent" | "matched" | "limited" | "served" | "refused" | "blocked";
  mismatched: boolean;
  failures: number;
  servedStale: boolean;
};

const mutation = {};
const clientSecretOptions = {
  checkUnderLocks: true,
  countFirstMismatch: false,
  limitEveryRequest: false,
  ...mutation,
};

const failureLimit = 1;

let current: Secret = "old";
const requests: Record<Client, Request | null> = { first: null, second: null };

export const sendRequest = (client: Client, secret: Secret) => {
  if (requests[client]) return;
  requests[client] = {
    secret,
    step: "sent",
    mismatched: false,
    failures: 0,
    servedStale: false,
  };
};

export const compareWithoutLock = (client: Client) => {
  const request = requests[client];
  if (request?.step !== "sent") return;
  const matches = request.secret === current;
  requests[client] = {
    ...request,
    step:
      matches && !clientSecretOptions.limitEveryRequest ? "matched" : "limited",
    mismatched: !matches,
  };
};

export const checkUnderLocks = (client: Client) => {
  const request = requests[client];
  if (request?.step !== "matched") return;
  const matches = request.secret === current;
  requests[client] =
    matches || !clientSecretOptions.checkUnderLocks
      ? { ...request, step: "served", servedStale: !matches }
      : {
          ...request,
          step: "limited",
          mismatched: true,
          failures: clientSecretOptions.countFirstMismatch ? 1 : 0,
        };
};

export const checkUnderLimits = (client: Client) => {
  const request = requests[client];
  if (request?.step !== "limited") return;
  const { first, second } = requests;
  if ((first?.failures ?? 0) + (second?.failures ?? 0) >= failureLimit) {
    requests[client] = { ...request, step: "blocked" };
    return;
  }
  requests[client] =
    request.secret === current
      ? { ...request, step: "served" }
      : {
          ...request,
          step: "refused",
          mismatched: true,
          failures: request.failures + 1,
        };
};

export const rotateSecret = () => {
  current = "new";
};

const everyRequest = (holds: (request: Request) => boolean) =>
  [requests.first, requests.second].every(
    (request) => request === null || holds(request),
  );

export const servedSecretIsCurrent = () =>
  everyRequest((request) => !request.servedStale);

export const onlyRefusalCountsAFailure = () =>
  everyRequest(
    ({ step, failures }) => failures === (step === "refused" ? 1 : 0),
  );

export const blockedSecretMismatched = () =>
  everyRequest(({ step, mismatched }) => step !== "blocked" || mismatched);
