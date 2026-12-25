type Attempt = "first" | "second";
type Progress = {
  cookie: number | null;
  browser: number | null | undefined;
  refused: boolean | null;
  done: boolean;
};

const mutation = {};
const signInOptions = {
  countUnderLock: true,
  lockCookie: true,
  knownCountsApart: true,
  bindToPassword: true,
  ...mutation,
};

const anHour = 1;
const inAll = 2;

let password = 0;
let held = 0;
let row: { id: number; password: number } | null = { id: 0, password: 0 };
const browsers = [{ hour: 0, all: 0 }];
let accountCount = 0;
let unknownFailures = 0;
let hours = 0;
let emailKey: Attempt | null = null;
const cookieKeys: (Attempt | null)[] = [null];
const attempts: Partial<Record<Attempt, Progress>> = {};
let checkedPastLimit = false;
let refusedByOthers = false;
let knownAfterPasswordChange = false;

export const startAttempt = (attempt: Attempt, sendsCookie: boolean) => {
  if (attempts[attempt]) return;
  attempts[attempt] = {
    cookie: sendsCookie ? held : null,
    browser: sendsCookie ? undefined : null,
    refused: null,
    done: false,
  };
};

export const findBrowser = (attempt: Attempt) => {
  const progress = attempts[attempt];
  if (!progress || progress.cookie === null) return;
  if (progress.browser !== undefined) return;
  if (signInOptions.lockCookie) {
    if (cookieKeys[progress.cookie]) return;
    cookieKeys[progress.cookie] = attempt;
  }
  const stored = row?.id === progress.cookie ? row : null;
  const known =
    stored !== null &&
    (stored.password === password || !signInOptions.bindToPassword);
  knownAfterPasswordChange ||= known && stored.password !== password;
  attempts[attempt] = { ...progress, browser: known ? stored.id : null };
};

export const lockEmail = (attempt: Attempt) => {
  const progress = attempts[attempt];
  if (!progress || progress.done || progress.browser !== null) return;
  if (emailKey) return;
  emailKey = attempt;
};

export const countFailures = (attempt: Attempt) => {
  const progress = attempts[attempt];
  if (!progress || progress.done || progress.refused !== null) return;
  const { browser } = progress;
  if (browser === undefined) return;
  if (browser === null) {
    if (signInOptions.countUnderLock && emailKey !== attempt) return;
    attempts[attempt] = { ...progress, refused: accountCount >= anHour };
    return;
  }
  const own = browsers[browser]?.hour ?? 0;
  const counted = signInOptions.knownCountsApart ? own : accountCount;
  refusedByOthers ||= counted >= anHour && own < anHour;
  attempts[attempt] = { ...progress, refused: counted >= anHour };
};

export const checkPassword = (attempt: Attempt, right: boolean) => {
  const progress = attempts[attempt];
  if (!progress || progress.done || progress.refused === null) return;
  const { browser } = progress;
  if (browser === undefined) return;
  if (browser === null && emailKey !== attempt) {
    if (signInOptions.countUnderLock) return;
  }
  if (!progress.refused) {
    const counts = browser === null ? null : browsers[browser];
    if (!counts) {
      checkedPastLimit ||= unknownFailures >= anHour;
      if (!right) {
        unknownFailures += 1;
        accountCount += 1;
      }
    } else if (!right) {
      counts.hour += 1;
      counts.all += 1;
      if (!signInOptions.knownCountsApart) accountCount += 1;
      if (counts.all === inAll && row?.id === browser) row = null;
    } else if (row?.id === browser && browsers.length < 2) {
      held = browsers.length;
      row = { id: held, password };
      browsers.push({ hour: 0, all: 0 });
      cookieKeys.push(null);
    }
  }
  if (emailKey === attempt) emailKey = null;
  if (progress.cookie !== null && cookieKeys[progress.cookie] === attempt) {
    cookieKeys[progress.cookie] = null;
  }
  attempts[attempt] = { ...progress, done: true };
};

export const hourPasses = () => {
  if (hours === 1) return;
  hours += 1;
  accountCount = 0;
  unknownFailures = 0;
  for (const counts of browsers) counts.hour = 0;
};

export const resetPassword = (leavesRow: boolean) => {
  if (password === 1) return;
  password = 1;
  if (!leavesRow) row = null;
};

export const unknownFailuresStayWithinTheHour = () =>
  unknownFailures <= anHour && !checkedPastLimit;

export const knownBrowserFailuresStayWithinLimits = () =>
  browsers.every(({ hour, all }) => hour <= anHour && all <= inAll);

export const othersNeverRefuseKnownBrowser = () => !refusedByOthers;

export const rowOfEarlierPasswordIsUnknown = () => !knownAfterPasswordChange;
