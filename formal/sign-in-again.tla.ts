type Person = "first" | "second";
type Request = {
  write: boolean;
  sentIn: number;
  answer: { refused: boolean; signIns: number } | null;
  state: "sent" | "waiting" | "done";
};

const mutation = {};
const signInAgainOptions = {
  ignoreLateRefusals: true,
  sendLateReadsAgain: true,
  ...mutation,
};

let session: Person | null = "first";
let ended = false;
let signIns = 0;
const requests: Request[] = [];
let who: { person: Person; signIns: number } | null = null;
let known = 0;
let confirmedAt = 0;
let askedAt: number | null = null;
let startedOver = false;

export const endSession = () => {
  if (ended) return;
  session = null;
  ended = true;
};

export const signIn = (person: Person) => {
  if (session !== null) return;
  session = person;
  signIns += 1;
};

export const sendRequest = (write: boolean) => {
  if (startedOver || requests.length === 2) return;
  requests.push({ write, sentIn: known, answer: null, state: "sent" });
};

export const answerRequest = (index: 0 | 1) => {
  const request = requests[index];
  if (request?.state !== "sent" || request.answer) return;
  request.answer = { refused: session !== "first", signIns };
};

export const receiveAnswer = (index: 0 | 1) => {
  const request = requests[index];
  if (startedOver || request?.state !== "sent" || !request.answer) return;
  const { refused, signIns: refusedAt } = request.answer;
  const late = request.sentIn !== known;
  if (refused && !(late && signInAgainOptions.ignoreLateRefusals)) {
    askedAt = refusedAt;
  }
  if (!refused || request.write) {
    request.state = "done";
  } else if (late && signInAgainOptions.sendLateReadsAgain) {
    requests[index] = { ...request, sentIn: known, answer: null };
  } else {
    request.state = "waiting";
  }
};

export const askWhoIsSignedIn = () => {
  if (startedOver || who || session === null) return;
  who = { person: session, signIns };
};

export const receiveWhoIsSignedIn = () => {
  if (!who) return;
  if (who.person === "second") {
    startedOver = true;
  } else if (askedAt !== null || who.signIns > confirmedAt) {
    known += 1;
    confirmedAt = who.signIns;
    askedAt = null;
    for (const [index, request] of requests.entries()) {
      if (request.state !== "waiting") continue;
      requests[index] = {
        ...request,
        sentIn: known,
        answer: null,
        state: "sent",
      };
    }
  }
  who = null;
};

export const lateRefusalAsksNothing = () =>
  startedOver || askedAt === null || askedAt >= confirmedAt;

export const readsWaitOnlyWhileAsked = () =>
  startedOver ||
  askedAt !== null ||
  requests.every(({ state }) => state !== "waiting");
