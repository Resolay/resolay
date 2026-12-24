type Receiver = "slow" | "quiet";

const mutation = {};
const inFlightOptions = {
  skipBusyReceivers: true,
  limitPerReceiver: true,
  countPlacesTaken: true,
  claimReadsPause: true,
  stopWaitsForSends: true,
  ...mutation,
};

const places = 3;
const perReceiver = 2;
const receivers: Receiver[] = ["slow", "quiet"];
const due: Record<Receiver, number> = { slow: 3, quiet: 3 };
const sending: Record<Receiver, number> = { slow: 0, quiet: 0 };
let pass: { busy: Receiver[]; free: number; slowPaused: boolean } | null = null;
let slowPaused = false;
let dispatcher: "running" | "stopping" | "stopped" = "running";
let batchesOverlapped = false;
let claimedWhilePaused = false;
let claimedDuringSend = false;

function placesTaken(): number {
  return sending.slow + sending.quiet;
}

export const beginPass = () => {
  if (pass || dispatcher !== "running") return;
  pass = {
    busy: inFlightOptions.skipBusyReceivers
      ? receivers.filter((receiver) => sending[receiver] > 0)
      : [],
    free: places - (inFlightOptions.countPlacesTaken ? placesTaken() : 0),
    slowPaused,
  };
};

export const claimDue = () => {
  if (!pass) return;
  const { busy } = pass;
  let { free } = pass;
  const paused = inFlightOptions.claimReadsPause ? slowPaused : pass.slowPaused;
  const takenBefore = placesTaken();
  pass = null;
  for (const receiver of receivers) {
    if (busy.includes(receiver) || (receiver === "slow" && paused)) continue;
    const claimed = Math.min(
      due[receiver],
      inFlightOptions.limitPerReceiver ? perReceiver : places,
      free,
    );
    if (claimed === 0) continue;
    claimedDuringSend ||= takenBefore > 0;
    batchesOverlapped ||= sending[receiver] > 0;
    claimedWhilePaused ||= receiver === "slow" && slowPaused;
    due[receiver] -= claimed;
    sending[receiver] += claimed;
    free -= claimed;
  }
};

export const finishSend = (receiver: Receiver) => {
  if (sending[receiver] > 0) sending[receiver] -= 1;
};

export const pauseSlowReceiver = () => {
  slowPaused = true;
};

export const requestStop = () => {
  if (dispatcher === "running") dispatcher = "stopping";
};

export const finishStop = () => {
  if (dispatcher !== "stopping" || pass) return;
  if (inFlightOptions.stopWaitsForSends && placesTaken() > 0) return;
  dispatcher = "stopped";
};

export const placesStayBounded = () => placesTaken() <= places;

export const laterBatchWaitsForEarlier = () => !batchesOverlapped;

export const receiverLeavesPlacesFree = () =>
  perReceiver < places &&
  receivers.every((receiver) => sending[receiver] <= perReceiver);

export const pausedReceiverGetsNoClaim = () => !claimedWhilePaused;

export const stopLeavesNothingInFlight = () =>
  dispatcher !== "stopped" || placesTaken() === 0;

export const inFlightCoverage = {
  get laterClaimDuringEarlier() {
    return claimedDuringSend;
  },
};
