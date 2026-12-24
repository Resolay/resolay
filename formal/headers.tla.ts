type Url = "old" | "new";
type Client = "first" | "second";
type Update = {
  url: Url;
  withHeaders: boolean;
  urlAtRequest: Url;
  committed: boolean;
};
type Request = { url: Url; headersFor: Url | null };
type Sent = Request & { urlWhenSent: Url; failure: "retry" | "final" | null };

const mutation = {};
const headersOptions = {
  compareUrlAtRequest: false,
  disableAfterMove: false,
  ...mutation,
};

let url: Url = "old";
let headersFor: Url | null = "old";
const updates: Record<Client, Update | null> = { first: null, second: null };
let attempt: Request | null = null;
const sent: Sent[] = [];
let disabled: { failedUrl: Url; url: Url } | null = null;

export const requestUpdate = (
  client: Client,
  newUrl: Url,
  withHeaders: boolean,
) => {
  if (updates[client]) return;
  updates[client] = {
    url: newUrl,
    withHeaders,
    urlAtRequest: url,
    committed: false,
  };
};

export const commitUpdate = (client: Client) => {
  const update = updates[client];
  if (!update || update.committed) return;
  const current = headersOptions.compareUrlAtRequest
    ? update.urlAtRequest
    : url;
  if (update.withHeaders) headersFor = update.url;
  else if (update.url !== current) headersFor = null;
  url = update.url;
  updates[client] = { ...update, committed: true };
};

export const readSubscription = () => {
  if (disabled || attempt || sent.length === 2) return;
  if (sent.some((request) => request.failure === null)) return;
  attempt = { url, headersFor };
};

export const sendRequest = () => {
  if (attempt === null) return;
  sent.push({ ...attempt, urlWhenSent: url, failure: null });
  attempt = null;
};

export const recordFailure = (final: boolean) => {
  const request = sent.find(({ failure }) => failure === null);
  if (!request) return;
  request.failure = final ? "final" : "retry";
  if (final && (request.url === url || headersOptions.disableAfterMove)) {
    disabled = { failedUrl: request.url, url };
  }
};

export const headersMatchRequestUrl = () =>
  sent.every(
    (request) =>
      request.headersFor === null || request.headersFor === request.url,
  );

export const onlyCurrentUrlDisables = () =>
  disabled === null || disabled.failedUrl === disabled.url;

export const headersCoverage = {
  get retryAfterMove() {
    const [first, retry] = sent;
    return (
      first?.headersFor === "old" &&
      first.urlWhenSent === "new" &&
      first.failure === "final" &&
      retry?.url === "new" &&
      retry.headersFor === null
    );
  },
};
