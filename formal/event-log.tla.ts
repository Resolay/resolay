type Writer = 0 | 1;
type Write = {
  phase: "idle" | "begun" | "allocated" | "inserted" | "finished";
  size: number;
  lastSeq: number;
};
type Delivery = {
  seq: number;
  prevSeq: number;
  state: "pending" | "succeeded";
  lease: number;
  waiting: boolean;
  attempt: number;
};
type Outcome = "accepted" | "failed" | "unacknowledged";
type Claim = {
  phase: "claimed" | "sent" | "responded" | "recorded";
  lease: number;
  attempt: number;
  seq: number;
  prevSeq: number;
  outcome: Outcome | null;
};
type Wire = { lease: number; seq: number; id: string; prevSeq: number };

const mutation = {};
const eventLogOptions = {
  deliveryOnly: false,
  lockHead: true,
  fullPageUsesHead: false,
  dropDelivery: false,
  useScanPredecessor: false,
  overwriteStale: false,
  dropReceipt: false,
  dropObservation: false,
  dropPredecessorHeader: false,
  leaveFailedClaimed: false,
  ignoreFailure: false,
  changeRetryIdentity: false,
  sendTwice: false,
  ...mutation,
};

const writes: [Write, Write] = [
  { phase: "idle", size: 0, lastSeq: 0 },
  { phase: "idle", size: 0, lastSeq: 0 },
];
let head = 0;
const committed: number[] = [];
let fanoutSeq = 0;
let lastMatchedSeq = 0;
let selected: number[] = [];
const deliveries: Delivery[] = [];
let poll: { head: number; page: number[]; limit: number } | null = null;
let after = 0;
const read: number[] = [];

let deliverySearch = false;
const claims: [Claim | null, Claim | null] = [null, null];
const sent: Wire[] = [];
const received: Wire[] = [];
let expiredLease = 0;
let staleOverwrite = false;
let failedRecord = false;
let missingReceipt = false;

function holdsHead(write: Write): boolean {
  return write.phase === "allocated" || write.phase === "inserted";
}

export const beginWrite = (writer: Writer, size: 1 | 2) => {
  if (
    eventLogOptions.deliveryOnly ||
    deliverySearch ||
    writes[writer].phase !== "idle"
  )
    return;
  writes[writer] = { phase: "begun", size, lastSeq: 0 };
};

export const allocateSeq = (writer: Writer) => {
  const tx = writes[writer];
  if (tx.phase !== "begun") return;
  const lastReserved = Math.max(head, ...writes.map((write) => write.lastSeq));
  if (eventLogOptions.lockHead && writes.some(holdsHead)) return;
  tx.phase = "allocated";
  tx.lastSeq = lastReserved + tx.size;
};

export const insertEvents = (writer: Writer) => {
  if (writes[writer].phase === "allocated") writes[writer].phase = "inserted";
};

function finishWrite(writer: Writer) {
  writes[writer] = { phase: "finished", size: 0, lastSeq: 0 };
}

export const commitWrite = (writer: Writer) => {
  const tx = writes[writer];
  if (tx.phase !== "inserted") return;
  for (let seq = tx.lastSeq - tx.size + 1; seq <= tx.lastSeq; seq += 1) {
    committed.push(seq);
  }
  head = Math.max(head, tx.lastSeq);
  finishWrite(writer);
};

export const rollbackWrite = (writer: Writer) => {
  if (writes[writer].phase === "begun" || holdsHead(writes[writer])) {
    finishWrite(writer);
  }
};

function matches(seq: number): boolean {
  return seq !== 2;
}

export const beginPoll = (limit: 1 | 2) => {
  if (eventLogOptions.deliveryOnly || deliverySearch || poll) return;
  poll = {
    head,
    limit,
    page: committed
      .filter((seq) => seq > after && matches(seq))
      .sort((left, right) => left - right)
      .slice(0, limit),
  };
};

export const finishPoll = () => {
  if (!poll) return;
  read.push(...poll.page);
  after =
    !eventLogOptions.fullPageUsesHead && poll.page.length === poll.limit
      ? (poll.page.at(-1) ?? after)
      : Math.max(after, poll.head);
  poll = null;
};

export const beginFanOut = () => {
  if (selected.length > 0) return;
  selected = committed
    .filter((seq) => seq > fanoutSeq)
    .sort((left, right) => left - right)
    .slice(0, 2);
};

export const commitFanOut = () => {
  let prev = eventLogOptions.useScanPredecessor ? fanoutSeq : lastMatchedSeq;
  for (const seq of selected) {
    if (!matches(seq)) continue;
    if (
      !eventLogOptions.dropDelivery &&
      !deliveries.some((row) => row.seq === seq)
    ) {
      deliveries.push({
        seq,
        prevSeq: prev,
        state: "pending",
        lease: 0,
        waiting: false,
        attempt: 0,
      });
    }
    prev = seq;
    lastMatchedSeq = seq;
  }
  fanoutSeq = selected.at(-1) ?? fanoutSeq;
  selected = [];
};

export const rollbackFanOut = () => {
  selected = [];
};

export const startDeliverySearch = () => {
  if (head || writes.some((write) => write.phase !== "idle")) return;
  deliverySearch = true;
  committed.push(1, 2, 3);
  head = 3;
};

function trackedDelivery(): Delivery | undefined {
  return deliveries.find((row) => row.seq === 3);
}

export const claimDelivery = (worker: Writer) => {
  const row = trackedDelivery();
  if (
    !deliverySearch ||
    !row ||
    claims[worker] ||
    (worker === 1 && !claims[0]) ||
    row.state !== "pending" ||
    row.waiting ||
    row.lease !== 0
  )
    return;
  const lease = worker + 1;
  row.lease = lease;
  claims[worker] = {
    phase: "claimed",
    lease,
    attempt: row.attempt + 1,
    seq: row.seq,
    prevSeq: row.prevSeq,
    outcome: null,
  };
};

function owns(row: Delivery, claim: Claim): boolean {
  return row.state === "pending" && row.lease === claim.lease;
}

function eventIdentity(seq: number): string {
  return `event-${seq}`;
}

export const sendDelivery = (worker: Writer) => {
  const claim = claims[worker];
  const row = trackedDelivery();
  if (!row || !claim || !owns(row, claim)) return;
  const repeat =
    eventLogOptions.sendTwice &&
    claim.phase === "sent" &&
    sent.filter((wire) => wire.lease === claim.lease).length === 1;
  if (claim.phase !== "claimed" && !repeat) return;
  claim.phase = "sent";
  const retry = sent.some(
    (wire) => wire.seq === claim.seq && wire.lease !== claim.lease,
  );
  sent.push({
    lease: claim.lease,
    seq: claim.seq,
    prevSeq: eventLogOptions.dropPredecessorHeader ? 0 : claim.prevSeq,
    id: eventIdentity(
      claim.seq +
        Number(
          retry && claim.attempt > 1 && eventLogOptions.changeRetryIdentity,
        ),
    ),
  });
};

export const receiveResponse = (worker: Writer, outcome: Outcome) => {
  const claim = claims[worker];
  if (claim?.phase !== "sent") return;
  claim.phase = "responded";
  claim.outcome = outcome;
  const message = sent.find((wire) => wire.lease === claim.lease);
  if (!eventLogOptions.dropObservation && message && outcome !== "failed") {
    received.push({ ...message });
  }
};

export const expireClaim = () => {
  const row = trackedDelivery();
  const claim = claims[0];
  if (
    !row ||
    !claim ||
    !owns(row, claim) ||
    (claim.phase !== "sent" && claim.phase !== "responded")
  )
    return;
  expiredLease = claim.lease;
  row.lease = 0;
};

export const makeRetryDue = () => {
  const row = trackedDelivery();
  if (deliverySearch && row?.waiting) row.waiting = false;
};

export const recordDelivery = (worker: Writer) => {
  const claim = claims[worker];
  const row = trackedDelivery();
  if (!row || claim?.phase !== "responded") return;
  const before = { ...row };
  const current = owns(row, claim);
  claim.phase = "recorded";
  if (
    current ||
    (eventLogOptions.overwriteStale && claims[1]?.phase === "sent")
  ) {
    if (claim.outcome === "accepted") {
      if (!eventLogOptions.dropReceipt) {
        row.attempt = claim.attempt;
        row.state = "succeeded";
        row.lease = 0;
      }
    } else if (!eventLogOptions.ignoreFailure || claim.outcome !== "failed") {
      row.attempt = claim.attempt;
      if (!eventLogOptions.leaveFailedClaimed) {
        row.lease = 0;
        row.waiting = true;
      }
    }
  }
  if (!current) {
    staleOverwrite ||=
      row.state !== before.state ||
      row.lease !== before.lease ||
      row.attempt !== before.attempt ||
      row.waiting !== before.waiting;
  } else if (claim.outcome === "accepted") {
    missingReceipt ||=
      row.state !== "succeeded" || row.attempt !== claim.attempt;
  } else {
    failedRecord ||=
      row.state !== "pending" ||
      row.lease !== 0 ||
      !row.waiting ||
      row.attempt !== claim.attempt;
  }
};

export const gaplessCommitOrder = () =>
  head === committed.length &&
  committed.every((seq, index) => seq === index + 1);

export const pollingReadsEachEligibleEventOnce = () => {
  const eligible = committed.filter((seq) => seq <= after && matches(seq));
  return (
    read.length === eligible.length &&
    read.every((seq, index) => seq === eligible[index])
  );
};

export const noCommittedEventLost = () => {
  const expected = committed.filter((seq) => seq <= fanoutSeq && matches(seq));
  return (
    expected.length === deliveries.length &&
    expected.every(
      (seq) => deliveries.filter((row) => row.seq === seq).length === 1,
    )
  );
};

export const predecessorsMatchCommittedEvents = () => {
  const expected = committed.filter((seq) => seq <= fanoutSeq && matches(seq));
  return (
    lastMatchedSeq === (expected.at(-1) ?? 0) &&
    [...deliveries, ...sent].every(({ seq, prevSeq }) => {
      const index = expected.indexOf(seq);
      return index >= 0 && prevSeq === (expected[index - 1] ?? 0);
    })
  );
};

export const staleOutcomePreservesCurrentClaim = () => !staleOverwrite;

export const failedDeliveryReturnsToRetry = () => !failedRecord;

export const acknowledgedDeliveryIsRecorded = () =>
  !missingReceipt &&
  claims.every(
    (claim) =>
      claim === null ||
      received.filter((wire) => wire.lease === claim.lease).length ===
        Number(
          claim.outcome === "accepted" || claim.outcome === "unacknowledged",
        ),
  );

export const retryKeepsEventIdentity = () =>
  sent.every(
    ({ seq, id }) => committed.includes(seq) && id === eventIdentity(seq),
  );

export const deliveredOnlyWithRetry = () =>
  sent.every((wire, index) =>
    sent
      .slice(0, index)
      .filter((prior) => prior.seq === wire.seq)
      .every(
        (prior) =>
          prior.lease !== wire.lease &&
          (expiredLease === prior.lease ||
            claims.some(
              (claim) =>
                claim?.lease === prior.lease &&
                claim.phase === "recorded" &&
                claim.outcome !== "accepted",
            )),
      ),
  ) &&
  received.every((wire) =>
    sent.some(
      (message) =>
        message.lease === wire.lease &&
        message.seq === wire.seq &&
        message.id === wire.id &&
        message.prevSeq === wire.prevSeq,
    ),
  );
