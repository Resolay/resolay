type Writer = 0 | 1;
type Write = {
  phase: "idle" | "begun" | "allocated" | "inserted" | "finished";
  size: number;
  lastSeq: number;
};
type Delivery = {
  seq: number;
  prevSeq: string | null;
  state: "pending" | "succeeded";
  nextAttemptAt: number;
  attempt: number;
};
type Outcome = "accepted" | "failed" | "unacknowledged";
type Claim = {
  phase:
    | "claimed"
    | "renewing"
    | "renewed"
    | "renewal-refused"
    | "setting-up"
    | "setup-refused"
    | "budget-approved"
    | "budget-refused"
    | "request-destroyed"
    | "sent"
    | "responded"
    | "recorded";
  token: number;
  sendDeadline: number;
  setupStarted: boolean;
  attempt: number;
  seq: number;
  prevSeq: string | null;
  outcome: Outcome | null;
};
type Wire = {
  expiredAtSend: boolean;
  replayFannedOut: boolean;
  worker: Writer;
  seq: number;
  id: string;
  prevSeq: string | null;
  attempt: number;
};
type Page = { after: number; head: number; page: number[]; limit: number };

type Search =
  | "all"
  | "log"
  | "first"
  | "later"
  | "first-replay"
  | "later-replay";
const search = "all" as Search;
const allowPauseBeyondMargin = false;
type RecordingPath = "all" | "http" | "post-connect";
const firstRecordingPath = "all" as RecordingPath;
const mutation = {};
const eventLogOptions = {
  deliveryOnly: false,
  lockHead: true,
  fullPageUsesHead: false,
  shortPageUsesLastRow: false,
  emptyPageStaysPut: false,
  emptyPageUsesHead: false,
  fanOutStopsAtMatch: false,
  dropDelivery: false,
  useScanPredecessor: false,
  overwriteStale: false,
  dropReceipt: false,
  dropObservation: false,
  dropPredecessorHeader: false,
  replayUsesZero: false,
  replayKeepsLease: false,
  leaveFailedClaimed: false,
  ignoreFailure: null as Outcome | null,
  changeRetryIdentity: false,
  sendTwice: false,
  sendAfterRefusedRenewal: false,
  skipSendBudgetCheck: false,
  startBudgetAfterRenewal: false,
  recordExpired: false,
  ...mutation,
};

const writes: [Write, Write] = [
  { phase: "idle", size: 0, lastSeq: 0 },
  { phase: "idle", size: 0, lastSeq: 0 },
];
let head = 0;
const committed: number[] = [];
const committedIdentities: Record<number, string> = {};
const eventRows: { seq: number; id: string }[] = [];
let fanoutSeq = 0;
let lastMatchedSeq = 0;
let selected: number[] = [];
let deliveries: Delivery[] = [];
let poll: Page | null = null;
let lastPoll: Page | null = null;
let expectedAfter = 0;
let expectedFanoutSeq = 0;
let expectedLastMatchedSeq = 0;
let after = 0;
let skippedSeq = 0;
const read: number[] = [];

let deliverySearch: 0 | 1 | 3 = 0;
const claims: [Claim | null, Claim | null] = [null, null];
const sent: Wire[] = [];
const received: [string | null, string | null] = [null, null];
let replay: "unused" | "inserted" | "reset" = "unused";
let now = 0;
let liveOwner: Writer | null = null;
const expired = [false, false];
const renewed = [false, false];
let approvedWithoutLeaseReserve = false;
let firstBudgetRefusedAfterExpiry = false;
let staleRecord: {
  worker: Writer;
  owner: Writer | null;
} | null = null;
let acceptedAfterReclaim = false;
let staleOverwrite = false;
let failedRecord = false;
let missingReceipt = false;
let secondClaimAllowed = false;

function publish(seq: number) {
  const id = `event-${seq}`;
  committed.push(seq);
  committedIdentities[seq] = id;
  eventRows.push({ seq, id });
}

function holdsHead(write: Write): boolean {
  return write.phase === "allocated" || write.phase === "inserted";
}

export const beginWrite = (writer: Writer, size: 1 | 2) => {
  if (
    eventLogOptions.deliveryOnly ||
    (search !== "all" && search !== "log") ||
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
    publish(seq);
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
  if (
    eventLogOptions.deliveryOnly ||
    (search !== "all" && search !== "log") ||
    deliverySearch ||
    poll
  )
    return;
  poll = {
    after,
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
  const { after: snapshotAfter, head: snapshotHead, page, limit } = poll;
  read.push(...page);
  const lastRow = page.at(-1);
  expectedAfter =
    page.length < limit
      ? Math.max(snapshotAfter, snapshotHead)
      : Math.max(...page);
  if (page.length === 0 && eventLogOptions.emptyPageStaysPut) {
    lastPoll = poll;
    poll = null;
    return;
  }
  if (
    lastRow !== undefined &&
    ((page.length === limit && !eventLogOptions.fullPageUsesHead) ||
      (page.length < limit && eventLogOptions.shortPageUsesLastRow))
  ) {
    after = lastRow;
  } else {
    after = eventLogOptions.emptyPageUsesHead
      ? snapshotHead
      : Math.max(after, snapshotHead);
  }
  lastPoll = poll;
  poll = null;
};

export const skipPastHead = () => {
  if (poll || head !== 2 || after !== head || skippedSeq) return;
  skippedSeq = head + 1;
  after = skippedSeq;
  expectedAfter = skippedSeq;
};

export const beginFanOut = () => {
  if (selected.length > 0) return;
  selected = committed
    .filter((seq) => seq > fanoutSeq)
    .sort((left, right) => left - right)
    .slice(0, 2);
};

function queueDelivery(seq: number, prevSeq: string | null) {
  deliveries = [
    ...deliveries,
    { seq, prevSeq, state: "pending" as const, nextAttemptAt: 0, attempt: 0 },
  ].sort((left, right) => left.seq - right.seq);
}

export const commitFanOut = () => {
  if (selected.length === 0) return;
  expectedFanoutSeq = Math.max(...selected);
  expectedLastMatchedSeq = Math.max(
    expectedLastMatchedSeq,
    ...selected.filter((seq) => seq !== 2),
  );
  let prev = eventLogOptions.useScanPredecessor ? fanoutSeq : lastMatchedSeq;
  for (const seq of selected) {
    if (!matches(seq)) continue;
    if (
      !eventLogOptions.dropDelivery &&
      !deliveries.some((row) => row.seq === seq)
    ) {
      queueDelivery(seq, String(prev));
    }
    prev = seq;
    lastMatchedSeq = seq;
  }
  fanoutSeq = eventLogOptions.fanOutStopsAtMatch
    ? Math.max(fanoutSeq, lastMatchedSeq)
    : (selected.at(-1) ?? fanoutSeq);
  selected = [];
};

export const rollbackFanOut = () => {
  selected = [];
};

export const startDeliverySearch = (seq: 1 | 3) => {
  if (
    search === "log" ||
    ((search === "first" || search === "first-replay") && seq !== 1) ||
    ((search === "later" || search === "later-replay") && seq !== 3) ||
    head ||
    poll ||
    lastPoll ||
    writes.some((write) => write.phase !== "idle")
  )
    return;
  deliverySearch = seq;
  for (const event of [1, 2, 3]) publish(event);
  head = 3;
};

function trackedDelivery(): Delivery | undefined {
  return deliveries.find((row) => row.seq === deliverySearch);
}

export const replayDelivery = () => {
  if (!deliverySearch || replay !== "unused" || selected.length > 0) return;
  const row = trackedDelivery();
  if (!row) {
    if (search === "first" || search === "later") return;
    queueDelivery(deliverySearch, null);
    replay = "inserted";
  } else if (
    row.state === "succeeded" ||
    (liveOwner === 0 && fanoutSeq === head)
  ) {
    if (liveOwner === 0) now += 1;
    liveOwner = null;
    row.state = "pending";
    row.attempt = 0;
    if (!eventLogOptions.replayKeepsLease) row.nextAttemptAt = now;
    replay = "reset";
  }
};

const leaseDuration = 4;
const sendBudgetReserve = 2;
const sendBudgetDuration = leaseDuration - sendBudgetReserve;

export const claimDelivery = (worker: Writer) => {
  const row = trackedDelivery();
  if (
    !row ||
    ((search === "first-replay" || search === "later-replay") &&
      replay !== "inserted") ||
    claims[worker] ||
    (worker === 1 && !claims[0]) ||
    row.state !== "pending" ||
    row.nextAttemptAt > now
  )
    return;
  if (worker === 1) {
    secondClaimAllowed =
      expired[0] ||
      replay === "reset" ||
      (claims[0]?.phase === "recorded" && claims[0]?.outcome !== "accepted");
  }
  row.nextAttemptAt = now + leaseDuration;
  liveOwner = worker;
  claims[worker] = {
    phase: "claimed",
    token: row.nextAttemptAt,
    sendDeadline: 0,
    setupStarted: false,
    attempt: row.attempt + 1,
    seq: row.seq,
    prevSeq: row.prevSeq,
    outcome: null,
  };
};

function matchesPendingToken(row: Delivery, claim: Claim): boolean {
  return row.state === "pending" && row.nextAttemptAt === claim.token;
}

export const beginRenewal = (worker: Writer) => {
  const claim = claims[worker];
  if (claim?.phase !== "claimed") return;
  claim.phase = "renewing";
  claim.sendDeadline = now + sendBudgetDuration;
};

export const renewDelivery = (worker: Writer, slowReply: boolean) => {
  const claim = claims[worker];
  const row = trackedDelivery();
  if (!row || claim?.phase !== "renewing") return;
  if (!matchesPendingToken(row, claim) || claim.token <= now) {
    claim.phase = "renewal-refused";
    return;
  }
  now += 1;
  row.nextAttemptAt = now + leaseDuration;
  claim.token = row.nextAttemptAt;
  claim.phase = "renewed";
  renewed[worker] = liveOwner === worker;
  if (slowReply) now += sendBudgetDuration;
  if (eventLogOptions.startBudgetAfterRenewal) {
    claim.sendDeadline = now + sendBudgetDuration;
  }
};

export const checkBeforeSetup = (worker: Writer) => {
  const claim = claims[worker];
  if (claim?.phase !== "renewed") return;
  const canStartSetup = now < claim.sendDeadline;
  if (worker === 0 && firstRecordingPath !== "all" && !canStartSetup) return;
  claim.setupStarted = canStartSetup;
  claim.phase = claim.setupStarted ? "setting-up" : "setup-refused";
};

export const checkSendBudget = (worker: Writer, slowSetup: boolean) => {
  const claim = claims[worker];
  if (claim?.phase !== "setting-up" || eventLogOptions.skipSendBudgetCheck)
    return;
  if (slowSetup && liveOwner !== worker) return;
  const checkedAt = slowSetup ? claim.token - sendBudgetReserve + 1 : now;
  const refused = checkedAt >= claim.sendDeadline;
  if (
    worker === 0 &&
    firstRecordingPath !== "all" &&
    (firstRecordingPath === "http" ? refused : !slowSetup || !refused)
  )
    return;
  now = checkedAt;
  if (refused) {
    claim.phase = "budget-refused";
    if (worker === 0) firstBudgetRefusedAfterExpiry = expired[worker];
  } else {
    claim.phase = "budget-approved";
    approvedWithoutLeaseReserve ||= claim.token - now < sendBudgetReserve;
  }
};

export const sendDelivery = (worker: Writer) => {
  const claim = claims[worker];
  if (!claim) return;
  const repeat =
    eventLogOptions.sendTwice &&
    claim.phase === "sent" &&
    sent.filter((wire) => wire.worker === worker).length === 1;
  if (
    claim.phase !== "budget-approved" &&
    !(eventLogOptions.skipSendBudgetCheck && claim.phase === "setting-up") &&
    !(
      eventLogOptions.sendAfterRefusedRenewal &&
      claim.phase === "renewal-refused"
    ) &&
    !repeat
  )
    return;
  claim.phase = "sent";
  const wrongEvent =
    eventLogOptions.changeRetryIdentity && claim.attempt > 1
      ? eventRows.find((row) => row.seq !== claim.seq)
      : undefined;
  const event = wrongEvent ?? eventRows.find((row) => row.seq === claim.seq);
  if (!event) throw new Error("Missing event for delivery");
  sent.push({
    expiredAtSend: expired[worker],
    replayFannedOut: replay === "inserted" && fanoutSeq >= claim.seq,
    worker,
    seq: event.seq,
    id: event.id,
    prevSeq:
      eventLogOptions.dropPredecessorHeader && claim.prevSeq === "1"
        ? null
        : eventLogOptions.replayUsesZero && claim.prevSeq === null
          ? "0"
          : claim.prevSeq,
    attempt: claim.attempt,
  });
};

export const receiveResponse = (worker: Writer, outcome: Outcome) => {
  const claim = claims[worker];
  if (claim?.phase !== "sent") return;
  claim.phase = "responded";
  claim.outcome = outcome;
  const message = sent.find((wire) => wire.worker === worker);
  if (worker === 0 && outcome === "accepted") {
    acceptedAfterReclaim =
      expired[0] && liveOwner === 1 && message?.expiredAtSend === false;
  }
  if (!eventLogOptions.dropObservation && message && outcome !== "failed") {
    received[worker] = observedRequest(message);
  }
};

export const destroyUnwrittenRequest = (worker: Writer) => {
  const claim = claims[worker];
  if (claim?.phase === "budget-refused") claim.phase = "request-destroyed";
};

export const handleSendRefusal = (worker: Writer) => {
  const claim = claims[worker];
  if (claim?.phase !== "request-destroyed" && claim?.phase !== "setup-refused")
    return;
  claim.phase = "responded";
  claim.outcome = "failed";
};

function expireLease(worker: Writer) {
  const claim = claims[worker];
  if (!claim || liveOwner !== worker || expired.some(Boolean)) return;
  now = claim.token;
  expired[worker] = true;
  liveOwner = null;
}

export const expireClaim = (worker: Writer) => {
  if (claims[worker]?.phase !== "budget-approved") expireLease(worker);
};

export const pauseBeyondMargin = (worker: Writer) => {
  if (allowPauseBeyondMargin && claims[worker]?.phase === "budget-approved")
    expireLease(worker);
};

export const makeRetryDue = () => {
  const row = trackedDelivery();
  if (
    !claims[1] &&
    row?.state === "pending" &&
    liveOwner === null &&
    row.nextAttemptAt > now
  ) {
    now = row.nextAttemptAt;
  }
};

export const recordDelivery = (worker: Writer) => {
  const claim = claims[worker];
  const row = trackedDelivery();
  if (!row || claim?.phase !== "responded") return;
  const before = { ...row };
  const owner = liveOwner;
  const expectedOwner = owner === worker;
  claim.phase = "recorded";
  if (
    (matchesPendingToken(row, claim) &&
      (claim.token > now || eventLogOptions.recordExpired)) ||
    (eventLogOptions.overwriteStale &&
      worker === 0 &&
      claims[1]?.phase === "sent")
  ) {
    if (claim.outcome === "accepted") {
      if (!eventLogOptions.dropReceipt) {
        row.attempt = claim.attempt;
        row.state = "succeeded";
      }
    } else if (eventLogOptions.ignoreFailure !== claim.outcome) {
      row.attempt = claim.attempt;
      if (!eventLogOptions.leaveFailedClaimed) {
        row.nextAttemptAt = now + leaseDuration + 1;
      }
    }
  }
  if (!expectedOwner) {
    staleRecord = { worker, owner };
    staleOverwrite ||= JSON.stringify(row) !== JSON.stringify(before);
  } else {
    liveOwner = null;
    if (claim.outcome === "accepted") {
      missingReceipt ||=
        row.state !== "succeeded" || row.attempt !== claim.attempt;
    } else {
      failedRecord ||=
        row.state !== "pending" ||
        row.nextAttemptAt <= now ||
        row.nextAttemptAt === claim.token ||
        row.attempt !== claim.attempt;
    }
  }
};

export const gaplessCommitOrder = () =>
  head === committed.length &&
  committed.every((seq, index) => seq === index + 1);

export const pollingReadsEachEligibleEventOnce = () => {
  const eligible = committed.filter(
    (seq) => seq <= after && matches(seq) && seq !== skippedSeq,
  );
  return (
    after === expectedAfter &&
    read.length === eligible.length &&
    read.every((seq, index) => seq === eligible[index])
  );
};

export const fanOutCursorsMatchBatch = () =>
  fanoutSeq === expectedFanoutSeq && lastMatchedSeq === expectedLastMatchedSeq;

export const noCommittedEventLost = () => {
  const expected = committed.filter(
    (seq) =>
      matches(seq) &&
      (seq <= fanoutSeq || (seq === deliverySearch && replay === "inserted")),
  );
  return (
    expected.length === deliveries.length &&
    expected.every(
      (seq) => deliveries.filter((row) => row.seq === seq).length === 1,
    )
  );
};

export const predecessorsMatchCommittedEvents = () => {
  const expected = committed.filter(matches);
  const predecessor = (seq: number) =>
    seq === deliverySearch && replay === "inserted"
      ? null
      : String(expected.filter((previous) => previous < seq).at(-1) ?? 0);
  return (
    [...deliveries, ...claims.flatMap((claim) => (claim ? [claim] : []))].every(
      ({ seq, prevSeq }) =>
        expected.includes(seq) && prevSeq === predecessor(seq),
    ) &&
    sent.every(
      (wire) => wire.prevSeq === predecessor(claims[wire.worker]?.seq ?? 0),
    )
  );
};

export const failedRenewalPreventsSend = () =>
  sent.every(({ worker }) => renewed[worker]);

export const sendApprovalPreservesLeaseReserve = () =>
  !approvedWithoutLeaseReserve;

export const staleOutcomePreservesCurrentClaim = () => !staleOverwrite;

export const failedDeliveryReturnsToRetry = () => !failedRecord;

export const acknowledgedDeliveryIsRecorded = () =>
  !missingReceipt &&
  claims.every(
    (claim, worker) =>
      claim === null ||
      (received[worker] !== null) ===
        (claim.outcome === "accepted" || claim.outcome === "unacknowledged"),
  );

export const retryKeepsEventIdentity = () =>
  sent.every((wire, index) => {
    const claim = claims[wire.worker];
    if (
      !claim ||
      wire.seq !== claim.seq ||
      wire.id !== committedIdentities[claim.seq]
    )
      return false;
    return sent
      .slice(0, index)
      .every(
        (prior) =>
          claims[prior.worker]?.seq !== claim.seq || prior.id === wire.id,
      );
  });

function observedRequest(wire: Wire): string {
  return `${wire.worker}/${wire.seq}/${wire.id}/${wire.prevSeq ?? ""}/${wire.attempt}`;
}

function receiverSawActualRequests(): boolean {
  return received.every(
    (observation) =>
      observation === null ||
      sent.some((wire) => observedRequest(wire) === observation),
  );
}

export const distinctAttemptsRequireRetryOrReplay = () =>
  sent.every(
    (wire, index) =>
      (wire.worker === 0 || secondClaimAllowed) &&
      sent.slice(0, index).every((prior) => prior.worker !== wire.worker),
  ) && receiverSawActualRequests();

export const deliveredOnlyWithRetry = () => {
  return (
    sent.every((wire, index) =>
      sent
        .slice(0, index)
        .filter(
          (prior) => claims[prior.worker]?.seq === claims[wire.worker]?.seq,
        )
        .every(
          (prior) =>
            prior.worker !== wire.worker &&
            (expired[prior.worker] ||
              replay === "reset" ||
              (claims[prior.worker]?.phase === "recorded" &&
                claims[prior.worker]?.outcome !== "accepted")),
        ),
    ) && receiverSawActualRequests()
  );
};

export const eventLogCoverage = {
  get fullPoll() {
    return (
      lastPoll !== null &&
      lastPoll.page.length === lastPoll.limit &&
      after < lastPoll.head
    );
  },
  get shortPoll() {
    return (
      lastPoll !== null &&
      lastPoll.page.length === 1 &&
      lastPoll.limit === 2 &&
      lastPoll.page[0] < after &&
      after === lastPoll.head
    );
  },
  get emptyPoll() {
    return (
      lastPoll !== null &&
      lastPoll.page.length === 0 &&
      lastPoll.head === 2 &&
      lastPoll.after === 1 &&
      after === 2 &&
      read.length === 1
    );
  },
  get claim() {
    return claims[0]?.phase === "claimed" && deliverySearch === 3;
  },
  get firstSend() {
    return sent.some((wire) => wire.seq === 1 && wire.prevSeq === "0");
  },
  get refusedRenewal() {
    return (
      claims[0]?.phase === "renewal-refused" &&
      claims[0].sendDeadline - sendBudgetDuration < claims[0].token &&
      expired[0] &&
      sent.length === 0
    );
  },
  get sendAfterRenewalExpiry() {
    return (
      deliverySearch === 3 &&
      expired[0] &&
      claims[0]?.phase === "sent" &&
      sent.some((wire) => wire.worker === 0 && wire.expiredAtSend)
    );
  },
  get expiredBudgetRefused() {
    return (
      firstBudgetRefusedAfterExpiry &&
      renewed[0] &&
      claims[0]?.phase === "recorded" &&
      claims[0].outcome === "failed" &&
      claims[0].setupStarted &&
      staleRecord?.worker === 0 &&
      staleRecord.owner === null &&
      sent.length === 0
    );
  },
  get renewalBudgetRefusalRetries() {
    const claim = claims[0];
    const row = trackedDelivery();
    return (
      renewed[0] &&
      claim?.phase === "recorded" &&
      claim.outcome === "failed" &&
      !claim.setupStarted &&
      claim.sendDeadline < now &&
      claim.token > now &&
      sent.length === 0 &&
      liveOwner === null &&
      row?.state === "pending" &&
      row.attempt === claim.attempt &&
      row.nextAttemptAt === now + leaseDuration + 1
    );
  },
  get staleRecord() {
    return (
      staleRecord?.worker === 0 &&
      staleRecord.owner === 1 &&
      sent[0]?.worker === 0 &&
      !sent[0].expiredAtSend &&
      sent.some((wire) => wire.worker === 1)
    );
  },
  get expiredDuringHttp() {
    return (
      acceptedAfterReclaim &&
      staleRecord?.worker === 0 &&
      staleRecord.owner === 1
    );
  },
  get retry() {
    return (
      claims[0]?.outcome === "failed" &&
      sent[0]?.worker === 0 &&
      sent.some((wire) => wire.attempt === 2)
    );
  },
  get replayBeforeFanOut() {
    return (
      replay === "inserted" &&
      fanoutSeq >= deliverySearch &&
      sent.some((wire) => wire.prevSeq === null && wire.replayFannedOut)
    );
  },
  get replayAfterSuccess() {
    return (
      replay === "reset" &&
      claims[0]?.outcome === "accepted" &&
      now < claims[0].token &&
      claims[1]?.phase === "claimed" &&
      claims[1].attempt === 1
    );
  },
};
