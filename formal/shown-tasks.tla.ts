type Source = "server" | "worker";

const mutation = {};
const shownTaskOptions = {
  keepNewerShown: true,
  showAcceptedChange: true,
  ...mutation,
};

const saved = 1;
let stored = 1;
let shown = 1;
let accepted = 1;
let sent: number | null = null;
const reads: (number | null)[] = [];

export const changeElsewhere = () => {
  if (stored < 5) stored += 1;
};

export const startRead = (source: Source) => {
  if (reads.length < 3) reads.push(source === "server" ? stored : saved);
};

export const answerRead = (read: 0 | 1 | 2) => {
  const answer = reads[read];
  if (answer === undefined || answer === null) return;
  reads[read] = null;
  if (!shownTaskOptions.keepNewerShown || answer >= shown) shown = answer;
};

export const sendChange = () => {
  if (sent !== null || stored === 5 || shown !== stored) return;
  stored += 1;
  sent = stored;
};

export const answerChange = () => {
  if (sent === null) return;
  accepted = sent;
  if (shownTaskOptions.showAcceptedChange && sent > shown) shown = sent;
  sent = null;
};

export const acceptedChangeStaysShown = () => shown >= accepted;
