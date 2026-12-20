type Writer = 0 | 1;
type Write = {
  phase: "idle" | "begun" | "allocated" | "inserted" | "finished";
  size: number;
  lastSeq: number;
};

type Delivery = {
  seq: number;
  prevSeq: number;
  status: "pending" | "claimed" | "delivered";
  attempts: number;
  receipts: number;
};

export const eventLogOptions = { lockHead: true };

const writes: [Write, Write] = [
  { phase: "idle", size: 0, lastSeq: 0 },
  { phase: "idle", size: 0, lastSeq: 0 },
];
let head = 0;
const committed: number[] = [];
let fanoutSeq = 0;
let selected: number[] = [];
const deliveries: Delivery[] = [];
let retriedSeq = 0;

export const beginWrite = (writer: Writer, size: 1 | 2) => {
  if (writes[writer].phase !== "idle") return;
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

function holdsHead(write: Write): boolean {
  return write.phase === "allocated" || write.phase === "inserted";
}

export const insertEvents = (writer: Writer) => {
  if (writes[writer].phase !== "allocated") return;
  writes[writer].phase = "inserted";
};

export const commitWrite = (writer: Writer) => {
  const tx = writes[writer];
  if (tx.phase !== "inserted") return;
  for (let seq = tx.lastSeq - tx.size + 1; seq <= tx.lastSeq; seq += 1) {
    committed.push(seq);
  }
  head = Math.max(head, tx.lastSeq);
  finishWrite(writer);
};

function finishWrite(writer: Writer) {
  writes[writer] = { phase: "finished", size: 0, lastSeq: 0 };
}

export const rollbackWrite = (writer: Writer) => {
  if (writes[writer].phase === "begun" || holdsHead(writes[writer])) {
    finishWrite(writer);
  }
};

export const beginFanOut = () => {
  if (selected.length > 0) return;
  selected = committed
    .filter((seq) => seq > fanoutSeq)
    .sort((left, right) => left - right)
    .slice(0, 2);
};

export const commitFanOut = () => {
  for (const seq of selected) {
    if (deliveries.some((row) => row.seq === seq)) continue;
    deliveries.push({
      seq,
      prevSeq: deliveries.at(-1)?.seq ?? 0,
      status: "pending",
      attempts: 0,
      receipts: 0,
    });
  }
  fanoutSeq = selected.at(-1) ?? fanoutSeq;
  selected = [];
};

export const rollbackFanOut = () => {
  selected = [];
};

export const claimDelivery = (seq: 1 | 2 | 3 | 4) => {
  const delivery = deliveries.find((row) => row.seq === seq);
  if (delivery?.status === "pending") delivery.status = "claimed";
};

export const finishDelivery = (
  seq: 1 | 2 | 3 | 4,
  outcome: "accepted" | "failed" | "unacknowledged",
) => {
  const delivery = deliveries.find((row) => row.seq === seq);
  if (delivery?.status !== "claimed") return;
  if (outcome !== "accepted" && retriedSeq !== 0) return;
  delivery.attempts += 1;
  if (outcome !== "failed") delivery.receipts += 1;
  if (outcome === "accepted") {
    delivery.status = "delivered";
  } else {
    retriedSeq = seq;
    delivery.status = "pending";
  }
};

export const gaplessCommitOrder = () =>
  head === committed.length &&
  committed.every((seq, index) => seq === index + 1);

export const noCommittedEventLost = () =>
  committed.every(
    (seq) =>
      seq > fanoutSeq ||
      deliveries.filter((delivery) => delivery.seq === seq).length === 1,
  ) &&
  deliveries.every(
    (delivery, index) =>
      committed.includes(delivery.seq) &&
      delivery.seq <= fanoutSeq &&
      delivery.prevSeq === (deliveries[index - 1]?.seq ?? 0) &&
      delivery.prevSeq < delivery.seq,
  );

export const deliveredOnlyWithRetry = () =>
  deliveries.every(
    ({ seq, attempts, receipts, status }) =>
      receipts <= attempts &&
      attempts === Number(seq === retriedSeq) + Number(status === "delivered"),
  );
