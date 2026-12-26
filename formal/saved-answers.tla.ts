type Answer = { session: number; read: boolean; written: boolean };
type Step = { answer: number | null; session: number };

const mutation = {};
const savedAnswerOptions = {
  checkSessionAtWrite: true,
  checkLatestAtWrite: true,
  checkRequestOrder: true,
  rememberCleanup: true,
  endOnUnauthorized: true,
  ...mutation,
};

let session = 0;
const answers: Answer[] = [];
let latest: number | null = null;
const queue: Step[] = [];
let saved: number | null = null;
let deletedBefore = 0;

let listInFlight = false;
let lateList: number | null = null;
let unauthorized = false;
let cleanupFailed = false;
let blocked = false;
let shown = false;

export const requestList = () => {
  if (answers.length === 0 && session === 0) listInFlight = true;
};

function receiveAnswer() {
  if (answers.length === 3) return;
  latest = answers.length;
  answers.push({ session, read: false, written: false });
}

export const answerArrives = () => {
  if (!cleanupFailed && !unauthorized && lateList === null) receiveAnswer();
};

export const earlierListArrives = () => {
  if (!listInFlight || saved !== 0 || answers.length !== 1 || session !== 0)
    return;
  listInFlight = false;
  lateList = answers.length;
  const newerList = latest;
  receiveAnswer();
  if (savedAnswerOptions.checkRequestOrder) latest = newerList;
};

export const readBody = (answer: 0 | 1 | 2) => {
  const arrived = answers[answer];
  if (!arrived || arrived.read) return;
  arrived.read = true;
  queue.push({ answer, session: arrived.session });
};

export const endSession = () => {
  if (session === 2 || cleanupFailed || unauthorized) return;
  session += 1;
  queue.push({ answer: null, session });
};

export const receive401 = () => {
  if (session !== 0 || saved === null || unauthorized) return;
  if (savedAnswerOptions.endOnUnauthorized) endSession();
  unauthorized = true;
};

export const failCleanup = () => {
  if (queue[0]?.answer !== null || saved === null || unauthorized) return;
  queue.shift();
  cleanupFailed = true;
  blocked = true;
};

export const restart = () => {
  if (cleanupFailed) blocked = savedAnswerOptions.rememberCleanup;
};

export const losePersonRequest = () => {
  if (queue.length || (!unauthorized && !cleanupFailed)) return;
  if (blocked) saved = null;
  shown = saved !== null;
};

export const runNextWrite = () => {
  const step = queue.shift();
  if (!step) return;
  if (step.answer === null) {
    saved = null;
    deletedBefore = step.session;
    return;
  }
  const arrived = answers[step.answer];
  if (!arrived) return;
  if (savedAnswerOptions.checkSessionAtWrite && step.session !== session) {
    return;
  }
  const isLatest = latest === step.answer;
  if (savedAnswerOptions.checkLatestAtWrite && !isLatest) return;
  if (isLatest) latest = null;
  arrived.written = true;
  saved = step.answer;
};

export const endedSessionAnswersStayDeleted = () => {
  const answer = saved === null ? undefined : answers[saved];
  return answer === undefined || answer.session >= deletedBefore;
};

export const laterAnswerIsNotReplaced = () => {
  const kept = saved;
  const answer = kept === null ? undefined : answers[kept];
  return (
    kept === null ||
    answer === undefined ||
    answers.every(
      (other, arrival) =>
        !other.written || arrival <= kept || other.session !== answer.session,
    )
  );
};

export const olderListStaysOut = () => lateList === null || saved !== lateList;

export const cleanupPrecedesUse = () => !cleanupFailed || !shown;

export const lostPersonRequestShowsNothing = () => !unauthorized || !shown;
