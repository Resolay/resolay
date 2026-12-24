type Phase =
  | "queued"
  | "claimed"
  | "read"
  | "renewed"
  | "sent"
  | "not-visible"
  | "left-pending";

const mutation = {};
const sendChecksOptions = {
  renewalChecksReceiver: true,
  readChecksVisibility: true,
  ...mutation,
};

let paused = false;
let ownerReadsEvent = true;
let phase: Phase = "queued";
let ownerReadWhenChecked = true;
let pausedWhenRenewed = false;
let pausedWhenSent = false;

export const pauseReceiver = () => {
  paused = true;
};

export const leaveTeam = () => {
  ownerReadsEvent = false;
};

export const claim = () => {
  if (phase === "queued" && !paused) phase = "claimed";
};

export const readOwner = () => {
  if (phase !== "claimed") return;
  ownerReadWhenChecked = ownerReadsEvent;
  phase =
    sendChecksOptions.readChecksVisibility && !ownerReadsEvent
      ? "not-visible"
      : "read";
};

export const renewClaim = () => {
  if (phase !== "read") return;
  pausedWhenRenewed = paused;
  phase =
    sendChecksOptions.renewalChecksReceiver && paused
      ? "left-pending"
      : "renewed";
};

export const sendRequest = () => {
  if (phase !== "renewed") return;
  pausedWhenSent = paused;
  phase = "sent";
};

export const requestOnlyToReceiverOnAtRenewal = () =>
  phase !== "sent" || !pausedWhenRenewed;

export const requestOnlyToOwnerWhoReadAtCheck = () =>
  phase !== "sent" || ownerReadWhenChecked;

export const sendChecksCoverage = {
  get pausedAfterRenewalStillSent() {
    return pausedWhenSent && !pausedWhenRenewed;
  },
};
