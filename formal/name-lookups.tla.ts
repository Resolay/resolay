type Name = "silent" | "quick" | "third";
type Request = {
  name: Name;
  phase: "waiting" | "woken" | "joined";
  expired: boolean;
};

const mutation = {};
const lookupOptions = {
  shareRunningLookup: true,
  recheckAfterWake: true,
  leaveAtDeadline: true,
  ...mutation,
};

const places = 2;
const requests: (Request | "done" | null)[] = [null, null, null, null];
const running: Record<Name, number> = { silent: 0, quick: 0, third: 0 };
let startedAfterDeadline = false;

function placesTaken(): number {
  return running.silent + running.quick + running.third;
}

function joinOrStart(request: Request, checkPlaces: boolean) {
  if (lookupOptions.shareRunningLookup && running[request.name] > 0) {
    request.phase = "joined";
  } else if (checkPlaces && placesTaken() >= places) {
    request.phase = "waiting";
  } else {
    startedAfterDeadline ||= request.expired;
    running[request.name] += 1;
    request.phase = "joined";
  }
}

export const ask = (name: Name) => {
  const next = requests.indexOf(null);
  if (next === -1) return;
  const asked: Request = { name, phase: "waiting", expired: false };
  requests[next] = asked;
  joinOrStart(asked, true);
};

export const lookupEnds = (name: Name) => {
  if (running[name] === 0) return;
  running[name] -= 1;
  for (const [index, request] of requests.entries()) {
    if (request === null || request === "done") continue;
    if (request.phase === "waiting") request.phase = "woken";
    if (request.phase === "joined" && request.name === name) {
      requests[index] = "done";
    }
  }
};

export const resume = (request: 0 | 1 | 2 | 3) => {
  const woken = requests[request];
  if (!woken || woken === "done" || woken.phase !== "woken") return;
  joinOrStart(woken, lookupOptions.recheckAfterWake);
};

export const deadline = (request: 0 | 1 | 2 | 3) => {
  const late = requests[request];
  if (!late || late === "done") return;
  if (late.phase === "joined" || lookupOptions.leaveAtDeadline) {
    requests[request] = "done";
  } else {
    late.expired = true;
  }
};

export const lookupsStayWithinPlaces = () => placesTaken() <= places;

export const oneLookupPerName = () =>
  running.silent <= 1 && running.quick <= 1 && running.third <= 1;

export const expiredWaitStartsNoLookup = () => !startedAfterDeadline;
