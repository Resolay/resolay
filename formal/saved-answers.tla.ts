type Answer = { session: number; read: boolean; written: boolean };
type Page = { tab: number; session: number };
type Reading = { session: number; askedIn: number | null; pages: Page[] };
type Step = {
  answer: number | null;
  session: number;
  list: Page[] | "denied" | null;
};

const mutation = {};
const savedAnswerOptions = {
  checkSessionAtWrite: true,
  checkLatestAtWrite: true,
  checkRequestOrder: true,
  requireCompleteBody: true,
  endOnUnauthorized: true,
  checkProblemAndCredentials: true,
  removeTaskAnswers: true,
  matchTask: true,
  keepTabsApart: true,
  waitForLastPage: true,
  keepFirstSession: true,
  checkDenialAtWrite: true,
  ...mutation,
};

let session = 0;
const answers: Answer[] = [];
let latest: number | null = null;
const queue: Step[] = [];
let saved: number | null = null;
let deletedBefore = 0;

let interrupted = false;
let obsoleteWrite = false;
let refusal: "expired" | "other" | null = null;
let denied = false;
let task = { detail: true, timeline: true, subscribers: true };
let otherTask = true;

let readingsBegun = 0;
const tabs: Reading[] = [
  { session: 0, askedIn: null, pages: [] },
  { session: 0, askedIn: null, pages: [] },
];
let lastTabRead: 0 | 1 = 0;
let list: Page[] | null = null;
let teamDenied = false;
let teamForgotten = false;

export const startRequest = () => {
  if (answers.length === 3 || refusal || denied || interrupted) return;
  if (readingsBegun) return;
  answers.push({ session, read: false, written: false });
};

export const readBody = (answer: 0 | 1 | 2) => {
  const arrived = answers[answer];
  if (!arrived || arrived.read || (interrupted && answer === 1)) return;
  if (
    !savedAnswerOptions.checkRequestOrder ||
    latest === null ||
    answer > latest
  )
    latest = answer;
  arrived.read = true;
  queue.push({ answer, session: arrived.session, list: null });
};

export const interruptBody = () => {
  if (session || answers.length !== 2 || answers[1]?.read) return;
  interrupted = true;
  if (!savedAnswerOptions.requireCompleteBody) latest = 1;
};

export const endSession = () => {
  if (session >= (readingsBegun ? 1 : 2) || refusal || denied) return;
  session += 1;
  queue.push({ answer: null, session, list: null });
};

export const askFirstPage = (tab: 0 | 1) => {
  if (answers.length || teamDenied || readingsBegun !== tab) return;
  readingsBegun += 1;
  tabs[tab] = { session, askedIn: session, pages: [] };
};

export const askNextPage = (tab: 0 | 1) => {
  const own = tabs[tab];
  if (teamDenied || own?.askedIn !== null || own.pages.length !== 1) return;
  const earlier = tabs[savedAnswerOptions.keepTabsApart ? tab : lastTabRead];
  if (!earlier) return;
  tabs[tab] = {
    session: savedAnswerOptions.keepFirstSession ? earlier.session : session,
    askedIn: session,
    pages: [...earlier.pages],
  };
};

export const receivePage = (tab: 0 | 1) => {
  const reading = tabs[tab];
  if (!reading || reading.askedIn === null) return;
  const { askedIn } = reading;
  reading.askedIn = null;
  if (askedIn !== session) {
    reading.pages = [];
    return;
  }
  reading.pages.push({ tab, session: askedIn });
  if (!savedAnswerOptions.keepTabsApart) lastTabRead = tab;
  if (reading.pages.length < 2 && savedAnswerOptions.waitForLastPage) return;
  queue.push({ answer: null, session: reading.session, list: reading.pages });
  tabs[tab] = { session: 0, askedIn: null, pages: [] };
};

export const denyTeam = () => {
  if (!readingsBegun || teamDenied) return;
  teamDenied = true;
  queue.push({ answer: null, session, list: "denied" });
};

export const receive401 = (
  reason: "unauthenticated" | "credentials" | "no-cookie" | "authorization",
) => {
  if (session || refusal || denied || saved !== 0 || answers.length !== 1)
    return;
  const expired = reason === "unauthenticated";
  if (
    savedAnswerOptions.endOnUnauthorized &&
    (expired || !savedAnswerOptions.checkProblemAndCredentials)
  )
    endSession();
  refusal = expired ? "expired" : "other";
};

export const denyTask = (status: 403 | 404) => {
  if (session || refusal || denied || answers.length !== 1 || saved !== 0)
    return;
  denied = status === 403 || status === 404;
  if (savedAnswerOptions.removeTaskAnswers)
    task = { detail: false, timeline: false, subscribers: false };
  if (!savedAnswerOptions.matchTask) otherTask = false;
};

export const runNextWrite = () => {
  const step = queue.shift();
  if (!step) return;
  if (step.list === "denied") {
    list = null;
    teamForgotten = true;
    return;
  }
  if (step.list !== null) {
    if (savedAnswerOptions.checkSessionAtWrite && step.session !== session)
      return;
    if (savedAnswerOptions.checkDenialAtWrite && teamDenied) return;
    list = step.list;
    return;
  }
  if (step.answer === null) {
    saved = null;
    list = null;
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
  obsoleteWrite = !isLatest;
  arrived.written = true;
  saved = step.answer;
};

export const endedSessionAnswersStayDeleted = () => {
  const answer = saved === null ? undefined : answers[saved];
  return answer === undefined || answer.session >= deletedBefore;
};

export const savedListIsOneReading = () =>
  list === null || (list.length === 2 && list[0]?.tab === list[1]?.tab);

export const endedSessionPagesStayDeleted = () =>
  list === null || list.every((page) => page.session >= deletedBefore);

export const deniedTeamStaysForgotten = () => !teamForgotten || list === null;

export const laterAnswerIsNotReplaced = () => {
  const kept = saved;
  const answer = kept === null ? undefined : answers[kept];
  return (
    kept === null ||
    answer === undefined ||
    answers.every(
      (other, order) =>
        !other.written || order <= kept || other.session !== answer.session,
    )
  );
};

export const queuedWritesCheckOrder = () => !obsoleteWrite;

export const completeAnswerSurvives = () =>
  !interrupted ||
  session !== 0 ||
  !answers[0]?.read ||
  queue.length !== 0 ||
  saved === 0;

export const lostPersonRequestShowsNothing = () =>
  refusal !== "expired" || queue.length !== 0 || saved === null;

export const refusalKeepsSession = () => refusal !== "other" || session === 0;

export const onlyDeniedTaskIsRemoved = () =>
  !denied ||
  (!task.detail &&
    !task.timeline &&
    !task.subscribers &&
    otherTask &&
    saved === 0);
