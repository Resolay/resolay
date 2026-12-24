type Answer = { session: number; read: boolean; written: boolean };
type Step = { answer: number | null; session: number };

const mutation = {};
const savedAnswerOptions = {
  checkSessionAtWrite: true,
  checkLatestAtWrite: true,
  ...mutation,
};

let session = 0;
const answers: Answer[] = [];
let latest: number | null = null;
const queue: Step[] = [];
let saved: number | null = null;
let deletedBefore = 0;

export const answerArrives = () => {
  if (answers.length === 3) return;
  latest = answers.length;
  answers.push({ session, read: false, written: false });
};

export const readBody = (answer: 0 | 1 | 2) => {
  const arrived = answers[answer];
  if (!arrived || arrived.read) return;
  arrived.read = true;
  queue.push({ answer, session: arrived.session });
};

export const endSession = () => {
  if (session === 2) return;
  session += 1;
  queue.push({ answer: null, session });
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
