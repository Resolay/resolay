type Person = "ada" | "grace";
type Request = {
  kind: "me" | "write";
  page: number;
  shown: Person | null;
  expected: Person | null;
  session: Person;
};

const mutation = {};
const sessionPersonOptions = {
  sendExpectedPerson: true,
  askWhoIsSignedIn: true,
  ...mutation,
};

let session: Person = "ada";
let sessionChanges = 0;
let page = 0;
let shown: Person | null = null;
const requests: (Request | null)[] = [null, null];
let writtenForAnother = false;
let validPageStartedOver = false;

function send(kind: Request["kind"], expected: Person | null) {
  const slot = requests[0] === null ? 0 : 1;
  if (requests[slot] !== null) return;
  requests[slot] = {
    kind,
    page,
    shown,
    expected: sessionPersonOptions.sendExpectedPerson ? expected : null,
    session,
  };
}

function startOver(sessionWhenAsked: Person) {
  validPageStartedOver ||= sessionWhenAsked === shown;
  page += 1;
  shown = null;
}

export const changeSession = () => {
  if (sessionChanges === 2) return;
  session = session === "ada" ? "grace" : "ada";
  sessionChanges += 1;
};

export const readMe = () => send("me", shown);

export const write = () => {
  if (shown !== null) send("write", shown);
};

export const receive = (slot: 0 | 1) => {
  const request = requests[slot];
  if (!request) return;
  requests[slot] = null;
  const refused =
    request.expected !== null && request.expected !== request.session;
  if (!refused && request.kind === "write") {
    writtenForAnother ||= request.session !== request.shown;
  }
  if (request.page !== page) return;
  if (refused) {
    if (sessionPersonOptions.askWhoIsSignedIn) send("me", null);
    else startOver(session);
  } else if (request.kind === "me") {
    if (shown !== null && shown !== request.session) startOver(request.session);
    else shown = request.session;
  }
};

export const writesAreStoredForThePersonShown = () => !writtenForAnother;

export const lateRefusalKeepsAValidPage = () => !validPageStartedOver;

export const sessionPersonCoverage = {
  get lateRefusal() {
    return requests.some(
      (request) =>
        request?.kind === "me" &&
        request.expected === null &&
        request.shown !== null &&
        request.session === request.shown,
    );
  },
};
