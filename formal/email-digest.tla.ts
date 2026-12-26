const mutation = {};
const options = {
  holdDigest: true,
  recheckEligibility: true,
  keepSentMark: true,
  ...mutation,
};

let active = true;
let email = true;
let excluded = false;
let due = true;
let claimed: 0 | 1 | 2 = 0;
const sending: [boolean, boolean] = [false, false];
let accepted = 0;
let startedWhenIneligible = false;
let overlapped = false;

export const claim = (worker: 0 | 1) => {
  if (
    accepted > 0 ||
    !due ||
    (options.holdDigest && (sending[0] || sending[1]))
  )
    return;
  claimed = worker === 0 ? 1 : 2;
  due = false;
};

export const expire = () => {
  if (claimed !== 0) due = true;
};

export const start = (worker: 0 | 1) => {
  const eligible = active && email && !excluded;
  if (
    accepted > 0 ||
    sending[worker] ||
    claimed !== worker + 1 ||
    (options.recheckEligibility && !eligible)
  )
    return;
  overlapped ||= sending[worker === 0 ? 1 : 0];
  startedWhenIneligible ||= !eligible;
  sending[worker] = true;
};

export const loseConnection = (worker: 0 | 1) => {
  if (!sending[worker]) return;
  sending[worker] = false;
};

export const accept = (worker: 0 | 1) => {
  if (!sending[worker]) return;
  sending[worker] = false;
  accepted += 1;
  if (options.keepSentMark) excluded = false;
  claimed = 0;
};

export const suspend = () => {
  active = false;
};

export const reactivate = () => {
  if (active) return;
  active = true;
  if (accepted === 0) excluded = true;
};

export const disableEmail = () => {
  email = false;
};

export const enableEmail = () => {
  if (email) return;
  email = true;
  if (accepted === 0) excluded = true;
};

export const atMostOneSend = () => !overlapped && accepted <= 1;
export const onlyEligibleAtStart = () => !startedWhenIneligible;
export const acceptedDigestWasNotSkipped = () => accepted === 0 || !excluded;
