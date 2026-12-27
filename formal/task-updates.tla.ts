type Step = "status" | "comment";
type Request = {
  attempt: 0 | 1;
  step: Step;
  key: number;
  answer: "none" | "saved" | "refused";
  awaited: boolean;
};

const mutation = {};
const taskUpdateOptions = {
  commentNeedsSavedStatus: true,
  keepKey: true,
  ...mutation,
};

const started = [false, false];
const requests: Request[] = [];
const saved: { step: Step; key: number }[] = [];
let statusAsked = true;
let commentAsked = true;
let versionAsked = true;
let versionRead = true;

const send = (attempt: 0 | 1, step: Step) => {
  if (step === "comment" && !commentAsked) return;
  requests.push({
    attempt,
    step,
    key: taskUpdateOptions.keepKey ? 0 : attempt,
    answer: "none",
    awaited: true,
  });
};

export const leaveStatusOut = () => {
  if (started.includes(true) || !commentAsked) return;
  statusAsked = false;
};

export const leaveCommentOut = () => {
  if (started.includes(true) || !statusAsked) return;
  commentAsked = false;
};

export const leaveVersionOut = () => {
  if (started.includes(true)) return;
  versionAsked = false;
};

export const callTool = (attempt: 0 | 1) => {
  if (started[attempt]) return;
  started[attempt] = true;
  send(attempt, statusAsked ? "status" : "comment");
};

export const editElsewhere = () => {
  versionRead = false;
};

export const reachServer = (request: 0 | 1 | 2 | 3) => {
  const arriving = requests[request];
  if (arriving?.answer !== "none") return;
  const { step, key } = arriving;
  if (saved.some((write) => write.step === step && write.key === key)) {
    arriving.answer = "saved";
    return;
  }
  if (step === "status" && versionAsked && !versionRead) {
    arriving.answer = "refused";
    return;
  }
  if (step === "status") versionRead = false;
  saved.push({ step, key });
  arriving.answer = "saved";
};

export const receiveAnswer = (request: 0 | 1 | 2 | 3) => {
  const answered = requests[request];
  if (!answered?.awaited || answered.answer === "none") return;
  answered.awaited = false;
  if (answered.step === "status" && answered.answer === "saved")
    send(answered.attempt, "comment");
};

export const loseAnswer = (request: 0 | 1 | 2 | 3) => {
  const lost = requests[request];
  if (!lost?.awaited) return;
  lost.awaited = false;
  if (lost.step === "status" && !taskUpdateOptions.commentNeedsSavedStatus)
    send(lost.attempt, "comment");
};

export const noStepIsSavedTwice = () =>
  saved.every((write, at) =>
    saved.every((other, index) => index === at || other.step !== write.step),
  );

export const commentFollowsStatus = () =>
  !statusAsked || saved[0]?.step !== "comment";
