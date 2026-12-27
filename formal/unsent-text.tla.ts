type Person = "ada" | "grace";
type Text = 0 | 1;
type Request = { text: Text; key: number; by: Person; reached: boolean };
type Tab = {
  person: Person;
  line: { text: Text; key: number }[];
  awaited: number | null;
};

const mutation = {};
const unsentTextOptions = {
  keepKey: true,
  keepLost: true,
  firstOfTheLine: true,
  forgetForOthers: true,
  namePerson: true,
  askAfterADay: true,
  ...mutation,
};

const maxRequests = 3;
let signedIn: Person = "ada";
let confirmed = 0;
let keys = 0;
let reloads = 0;
let copied = false;
let forgotten = { requests: 0, saved: 0 };
const undecided: Text[] = [];
const tabs: [Tab, Tab] = [
  { person: "ada", line: [], awaited: null },
  { person: "ada", line: [], awaited: null },
];
const requests: Request[] = [];
const saved: { text: Text; key: number; as: Person }[] = [];

export const confirmText = () => {
  const [tab] = tabs;
  if (confirmed === 2 || tab.person !== "ada") return;
  tab.line.push({ text: confirmed as Text, key: keys });
  confirmed += 1;
  keys += 1;
};

export const copyTab = () => {
  const [from, to] = tabs;
  if (
    copied ||
    forgotten.requests > 0 ||
    from.person !== "ada" ||
    to.person !== "ada"
  )
    return;
  copied = true;
  to.line = from.line.map((entry) => ({ ...entry }));
};

export const sendText = (at: 0 | 1, place: 0 | 1) => {
  const tab = tabs[at];
  const entry = tab.line[place];
  if (!entry || tab.awaited !== null || requests.length === maxRequests) return;
  if (unsentTextOptions.firstOfTheLine && place > 0) return;
  const old = requests.slice(0, forgotten.requests);
  if (
    unsentTextOptions.askAfterADay &&
    old.some(({ key }) => key === entry.key)
  ) {
    tab.line = tab.line.filter(({ key }) => key !== entry.key);
    undecided.push(entry.text);
    return;
  }
  tab.awaited = requests.length;
  requests.push({ ...entry, by: tab.person, reached: false });
};

export const forgetKeys = () => {
  const [{ line, awaited }] = tabs;
  if (forgotten.requests > 0 || copied || signedIn !== "ada") return;
  if (awaited !== null || requests.some(({ reached }) => !reached)) return;
  if (!line.some(({ key }) => requests.some((each) => each.key === key)))
    return;
  forgotten = { requests: requests.length, saved: saved.length };
};

export const reachServer = (at: 0 | 1 | 2) => {
  const request = requests[at];
  if (!request || request.reached) return;
  request.reached = true;
  if (unsentTextOptions.namePerson && request.by !== signedIn) return;
  const { text, key } = request;
  const kept = saved.slice(forgotten.saved);
  if (kept.every((each) => each.key !== key || each.as !== signedIn))
    saved.push({ text, key, as: signedIn });
};

export const receiveAnswer = (at: 0 | 1) => {
  const tab = tabs[at];
  const request = tab.awaited === null ? undefined : requests[tab.awaited];
  if (!request || saved.every(({ key }) => key !== request.key)) return;
  tab.line = tab.line.filter(({ key }) => key !== request.key);
  tab.awaited = null;
};

export const loseAnswer = (at: 0 | 1) => {
  const tab = tabs[at];
  if (tab.awaited === null) return;
  if (!unsentTextOptions.keepLost) tab.line.shift();
  tab.awaited = null;
};

export const reloadTab = (at: 0 | 1) => {
  const tab = tabs[at];
  if (reloads === 1 || tab.person !== signedIn) return;
  reloads += 1;
  tab.awaited = null;
  if (unsentTextOptions.keepKey) return;
  for (const entry of tab.line) {
    entry.key = keys;
    keys += 1;
  }
};

export const signInAsOther = () => {
  signedIn = "grace";
};

export const noticeOther = (at: 0 | 1) => {
  const tab = tabs[at];
  if (tab.person === signedIn) return;
  tab.person = signedIn;
  tab.awaited = null;
  if (unsentTextOptions.forgetForOthers) tab.line = [];
};

export const noTextIsSavedTwice = () =>
  saved.every((each, at) =>
    saved.every((other, index) => index === at || other.text !== each.text),
  );

export const noTextIsSavedAsAnother = () =>
  saved.every(({ as }) => as === "ada");

export const textsAreSavedInTheOrderConfirmed = () =>
  saved.every(({ text }, at) => at === 0 || (saved[at - 1]?.text ?? 0) <= text);

export const everyTextIsAccountedFor = () =>
  signedIn !== "ada" ||
  ([0, 1] as const).every(
    (text) =>
      text >= confirmed ||
      saved.some((each) => each.text === text) ||
      undecided.includes(text) ||
      tabs[0].line.some((each) => each.text === text),
  );
