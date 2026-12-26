type Row = "none" | "pending" | "claimed" | "done";
type Item = "first" | "second" | "ping";
type Claim = { phase: "claiming" | "sending"; item: Item | "none" };

const mutation = {};
const claimOptions = { lockClaims: true, ...mutation };

const rows: Record<Item, Row> = { first: "none", second: "none", ping: "none" };
const claims: [Claim | null, Claim | null] = [null, null];
let holder: 0 | 1 | null = null;
const sent: Item[] = [];
let overlapped = false;

export const fanOutNotice = () => {
  if (rows.first === "none") rows.first = "pending";
  else if (rows.second === "none") rows.second = "pending";
};

export const queuePing = () => {
  if (rows.ping === "none") rows.ping = "pending";
};

export const beginClaim = (worker: 0 | 1, kind: "notice" | "ping") => {
  if (claims[worker] || (claimOptions.lockClaims && holder !== null)) return;
  if (claimOptions.lockClaims) holder = worker;
  const busy = rows.first === "claimed" || rows.second === "claimed";
  const next = rows.first === "pending" ? "first" : "second";
  const hasNotice = rows.first === "pending" || rows.second === "pending";
  const pingClear = rows.ping === "none" || rows.ping === "done";
  const wantPing = kind === "ping" && rows.ping === "pending";
  const wantNotice = kind === "notice" && pingClear && hasNotice;
  const item = busy ? "none" : wantPing ? "ping" : wantNotice ? next : "none";
  claims[worker] = { phase: "claiming", item };
};

export const commitClaim = (worker: 0 | 1) => {
  const claim = claims[worker];
  if (claim?.phase !== "claiming") return;
  if (holder === worker) holder = null;
  if (claim.item === "none" || rows[claim.item] !== "pending") {
    claims[worker] = null;
    return;
  }
  overlapped ||= claims[worker === 0 ? 1 : 0]?.phase === "sending";
  rows[claim.item] = "claimed";
  claims[worker] = { phase: "sending", item: claim.item };
};

export const finishSend = (worker: 0 | 1) => {
  const claim = claims[worker];
  if (claim?.phase !== "sending" || claim.item === "none") return;
  sent.push(claim.item);
  rows[claim.item] = "done";
  claims[worker] = null;
};

export const oneMessageAtATime = () => {
  const notices = sent.filter((item) => item !== "ping");
  return (
    !overlapped &&
    sent.length - notices.length <= 1 &&
    notices.length <= 2 &&
    notices.every((item, index) => item === (index === 0 ? "first" : "second"))
  );
};
