const mutation = {};
const options = { pauseBetweenAttempts: true, ...mutation };

let readerHeld = true;
let lockQueued = false;
let timedOut = false;
let readStarted = false;
let readFinished = false;
let migrationFinished = false;

export const requestExclusiveLock = () => {
  if (!readerHeld || lockQueued || timedOut || migrationFinished) return;
  lockQueued = true;
};

export const timeoutLockAttempt = () => {
  if (!readerHeld || !lockQueued) return;
  lockQueued = !options.pauseBetweenAttempts;
  timedOut = true;
};

export const startReadAfterTimeout = () => {
  if (!timedOut || readStarted) return;
  readStarted = true;
  readFinished = !lockQueued;
};

export const retryExclusiveLock = () => {
  if (!timedOut || migrationFinished) return;
  timedOut = false;
  lockQueued = true;
};

export const releaseReader = () => {
  if (!readerHeld) return;
  readerHeld = false;
  if (lockQueued) migrationFinished = true;
};

export const readFinishesBeforeReaderRelease = () =>
  !readStarted || readFinished || !readerHeld;
