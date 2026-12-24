type Receiver = "slow" | "quiet";

const mutation = {};
const inFlightOptions = {
  skipBusyReceivers: true,
  countPlacesTaken: true,
  ...mutation,
};

const places = 3;
const perReceiver = 2;
const receivers: Receiver[] = ["slow", "quiet"];
const due: Record<Receiver, number> = { slow: 3, quiet: 3 };
const sending: Record<Receiver, number> = { slow: 0, quiet: 0 };
let pass: { busy: Receiver[]; free: number } | null = null;
let batchesOverlapped = false;
let claimedDuringSend = false;

function placesTaken(): number {
  return sending.slow + sending.quiet;
}

export const beginPass = () => {
  if (pass) return;
  pass = {
    busy: inFlightOptions.skipBusyReceivers
      ? receivers.filter((receiver) => sending[receiver] > 0)
      : [],
    free: places - (inFlightOptions.countPlacesTaken ? placesTaken() : 0),
  };
};

export const claimDue = () => {
  if (!pass) return;
  const { busy } = pass;
  let { free } = pass;
  const takenBefore = placesTaken();
  pass = null;
  for (const receiver of receivers) {
    if (busy.includes(receiver)) continue;
    const claimed = Math.min(due[receiver], perReceiver, free);
    if (claimed === 0) continue;
    claimedDuringSend ||= takenBefore > 0;
    batchesOverlapped ||= sending[receiver] > 0;
    due[receiver] -= claimed;
    sending[receiver] += claimed;
    free -= claimed;
  }
};

export const finishSend = (receiver: Receiver) => {
  if (sending[receiver] > 0) sending[receiver] -= 1;
};

export const placesStayBounded = () => placesTaken() <= places;

export const laterBatchWaitsForEarlier = () => !batchesOverlapped;

export const inFlightCoverage = {
  get laterClaimDuringEarlier() {
    return claimedDuringSend;
  },
};
