const mutation = {};
const options = {
  acknowledgeMatchingRead: true,
  respectDiscard: true,
  ...mutation,
};

type Field = 0 | 1;
type Text = 0 | 1 | 2;
type Draft = {
  text: Text;
  version: number;
  queued: boolean;
  discarded: boolean;
  step: "ready" | "refused" | "saved" | "read" | "conflict" | "done" | "lost";
};

let version = 1;
let changedElsewhere = false;
const drafts: [Draft, Draft] = [
  { text: 0, version: 1, queued: true, discarded: false, step: "ready" },
  { text: 0, version: 1, queued: true, discarded: false, step: "ready" },
];

export const writeElsewhere = (field: Field, text: 1 | 2) => {
  if (changedElsewhere) return;
  changedElsewhere = true;
  drafts[field].text = text;
  version++;
};

export const patch = (field: Field) => {
  const draft = drafts[field];
  if (draft.step !== "ready") return;
  if (draft.version !== version) {
    draft.step = "refused";
    return;
  }
  draft.text = 1;
  draft.step = "saved";
  version++;
};

export const readAfterRefusal = (field: Field) => {
  const draft = drafts[field];
  if (draft.step !== "refused") return;
  if (draft.text === 1) {
    draft.step = "read";
    if (options.acknowledgeMatchingRead) draft.queued = false;
  } else if (draft.text === 0) {
    draft.version = version;
    draft.step = "ready";
  } else draft.step = "conflict";
};

export const receiveSave = (field: Field) => {
  const draft = drafts[field];
  if (draft.step !== "saved") return;
  draft.step = "done";
  draft.queued = false;
};

export const discard = (field: Field) => {
  const draft = drafts[field];
  if (draft.step !== "saved") return;
  draft.discarded = true;
  draft.queued = false;
};

export const loseSaveAnswer = (field: Field) => {
  const draft = drafts[field];
  if (draft.step !== "saved") return;
  draft.step = "lost";
  if (!options.respectDiscard) draft.queued = true;
};

export const confirmedProjectTextsAreCleared = () =>
  drafts.every(
    ({ step, queued }) => (step !== "read" && step !== "done") || !queued,
  );

export const discardedProjectTextsStayCleared = () =>
  drafts.every(({ discarded, queued }) => !discarded || !queued);
