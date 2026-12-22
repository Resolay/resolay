export type Destination = "alpha" | "beta";
export type UrlField = Destination | "omitted";
export type HeadersField = "omitted" | "set" | "clear";
export type Binding = Destination | "none";
export type HeaderWrite =
  | "none"
  | "rejected"
  | { boundTo: Destination; source: "stored" | "request" };
export type HeaderOpen = "opened" | "empty" | "refused";
export type HeaderCases = {
  writes: Record<string, HeaderWrite>;
  opens: Record<string, HeaderOpen>;
};

type Writer = "first" | "second";
type Secret = "initial" | Writer;
type Delivery = 0 | 1;
type Headers = { secret: Secret; boundTo: Destination } | null;
type Row = { url: Destination; headers: Headers };
type Request = { url: UrlField; headers: HeadersField; read: Row };
type Wire = {
  destination: Destination;
  secret: Secret | null;
  refused: boolean;
};
type Attempts = {
  snapshot: Row | null;
  outcomes: (Wire | "refused")[];
  done: boolean;
};

type Search = "all" | "unlocked";
const search = "all" as Search;
const realHeaders: HeaderCases = { writes: {}, opens: {} };
const mutation = {};
const headerOptions = {
  lockRow: true,
  carryHeadersToNewUrl: false,
  bindHeadersToStoredUrl: false,
  readHeadersSeparately: false,
  sendOnRefusal: false,
  ...mutation,
};
const rowLock = headerOptions.lockRow && search !== "unlocked";
const attemptLimits: [number, number] = search === "unlocked" ? [2, 0] : [2, 1];

const urlWhenRequestsWereWritten: Destination = "alpha";
let row: Row = {
  url: "alpha",
  headers: { secret: "initial", boundTo: "alpha" },
};
let lockHolder: Writer | null = null;
const requests: Record<Writer, Request | "done" | null> = {
  first: null,
  second: null,
};
const sealedFor: Record<Secret, Destination | null> = {
  initial: "alpha",
  first: null,
  second: null,
};
const deliveries: [Attempts, Attempts] = [
  { snapshot: null, outcomes: [], done: false },
  { snapshot: null, outcomes: [], done: false },
];
let headersSurvivedUrlChange = false;
let inFlightToOldUrl = false;

function bindingOf(headers: Headers): Binding {
  return headers === null ? "none" : headers.boundTo;
}

function openedFor(source: Row): HeaderOpen {
  const outcome =
    realHeaders.opens[`${source.url}/${bindingOf(source.headers)}`];
  if (!outcome) throw new Error("Missing open case. Run pnpm formal.");
  return outcome;
}

function writtenFor(
  read: Row,
  url: UrlField,
  headers: HeadersField,
): HeaderWrite {
  const result =
    realHeaders.writes[
      `${read.url}/${bindingOf(read.headers)}/${url}/${headers}`
    ];
  if (!result) throw new Error("Missing header case. Run pnpm formal.");
  return result;
}

export const lockSubscription = (
  writer: Writer,
  url: UrlField,
  headers: HeadersField,
) => {
  if (
    requests[writer] !== null ||
    (writer === "second" && requests.first === null) ||
    (rowLock && lockHolder !== null)
  )
    return;
  if (
    writtenFor(row, url, headers) === "rejected" &&
    !headerOptions.bindHeadersToStoredUrl
  ) {
    requests[writer] = "done";
    return;
  }
  requests[writer] = { url, headers, read: row };
  if (rowLock) lockHolder = writer;
};

export const updateSubscription = (writer: Writer) => {
  const request = requests[writer];
  if (request === null || request === "done") return;
  const { url, headers, read } = request;
  const result = writtenFor(read, url, headers);
  const target = url === "omitted" ? read.url : url;
  let written: Headers = null;
  if (result === "rejected") {
    written = { secret: writer, boundTo: read.url };
  } else if (result !== "none") {
    const secret = result.source === "request" ? writer : read.headers?.secret;
    if (!secret) throw new Error("Kept headers that were never stored");
    written = { secret, boundTo: result.boundTo };
  }
  if (
    headerOptions.carryHeadersToNewUrl &&
    headers === "omitted" &&
    target !== read.url &&
    read.headers
  ) {
    written = { secret: read.headers.secret, boundTo: target };
  }
  if (headers === "set") {
    sealedFor[writer] = url === "omitted" ? urlWhenRequestsWereWritten : url;
  }
  headersSurvivedUrlChange ||=
    headers === "omitted" && target !== read.url && written !== null;
  row = { url: url === "omitted" ? row.url : url, headers: written };
  requests[writer] = "done";
  lockHolder = null;
};

export const readSubscription = (delivery: Delivery) => {
  const current = deliveries[delivery];
  if (
    current.snapshot !== null ||
    current.done ||
    current.outcomes.length === attemptLimits[delivery]
  )
    return;
  deliveries[delivery] = { ...current, snapshot: row };
};

export const sendDelivery = (delivery: Delivery, accepted: boolean) => {
  const { snapshot, outcomes } = deliveries[delivery];
  if (snapshot === null) return;
  const source = headerOptions.readHeadersSeparately ? row : snapshot;
  const outcome = openedFor(source);
  const refused = outcome === "refused";
  const secret =
    outcome === "opened" && source.headers ? source.headers.secret : null;
  inFlightToOldUrl ||= secret !== null && snapshot.url !== row.url;
  const sent: Wire | "refused" =
    refused && !headerOptions.sendOnRefusal
      ? "refused"
      : { destination: snapshot.url, secret, refused };
  deliveries[delivery] = {
    snapshot: null,
    outcomes: [...outcomes, sent],
    done:
      (accepted && !refused) || outcomes.length + 1 === attemptLimits[delivery],
  };
};

function wires(): Wire[] {
  return deliveries.flatMap(({ outcomes }) =>
    outcomes.flatMap((outcome) => (outcome === "refused" ? [] : [outcome])),
  );
}

export const secretReachesOnlyItsDestination = () =>
  wires().every(
    (wire) =>
      wire.secret === null || sealedFor[wire.secret] === wire.destination,
  );

export const storedHeadersOpenForStoredUrl = () =>
  search === "unlocked" || openedFor(row) !== "refused";

export const urlChangeWithoutHeadersLeavesNone = () =>
  !headersSurvivedUrlChange;

export const refusedOpenSendsNothing = () =>
  wires().every((wire) => !wire.refused);

export const webhookHeadersCoverage = {
  get inFlightToOldUrl() {
    return inFlightToOldUrl;
  },
  get retryWithoutHeaders() {
    return deliveries.some(({ outcomes }) => {
      const first = outcomes.at(0);
      const retry = outcomes.at(1);
      return (
        first !== undefined &&
        retry !== undefined &&
        first !== "refused" &&
        retry !== "refused" &&
        first.secret !== null &&
        retry.secret === null &&
        first.destination !== retry.destination
      );
    });
  },
};
