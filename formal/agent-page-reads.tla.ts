type Batch = { version: number; requests: number[] };

const mutation = {};
const options = { joinStarted: false, ...mutation };
let version = 0;
let requests = 0;
let queued: number[] = [];
const started: Batch[] = [];
let stale = false;

export const askForPage = () => {
  if (requests === 2) return;
  requests += 1;
  const active = started[0];
  if (options.joinStarted && active) active.requests.push(version);
  else queued.push(version);
};

export const beginRead = () => {
  if (!queued.length) return;
  started.push({ version, requests: queued });
  queued = [];
};

export const changeTask = () => {
  if (version === 0) version = 1;
};

export const answerPage = (index: 0 | 1) => {
  const batch = started[index];
  if (!batch) return;
  stale ||= batch.requests.some((required) => required > batch.version);
  started.splice(index, 1);
};

export const noRequestJoinsAnOlderRead = () => !stale;
