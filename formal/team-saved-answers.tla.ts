const mutation = {};
export const options = { checkDeletion: true, ...mutation };

let deletion = 0;
let visible = true;
let inFlight: { deletion: number; visible: boolean } | null = null;
let saved: number | null = null;
let showedLateAnswer = false;

export const startRead = () => {
  if (inFlight === null) inFlight = { deletion, visible };
};

export const learnAboutDeletion = () => {
  if (deletion !== 0) return;
  deletion = 1;
  visible = false;
  saved = null;
};

export const restoreTeam = () => {
  if (deletion !== 0) visible = true;
};

export const finishRead = () => {
  if (inFlight === null) return;
  const answer = inFlight;
  inFlight = null;
  if (options.checkDeletion && answer.deletion !== deletion) return;
  if (answer.visible) {
    saved = answer.deletion;
    showedLateAnswer = answer.deletion < deletion;
  }
};

export const deletedAnswersStayGone = () =>
  (saved === null || saved === deletion) && !showedLateAnswer;
