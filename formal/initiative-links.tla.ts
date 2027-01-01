type Link = { linked: boolean; version: number };
type Request = { seen: Link; linked: boolean };

const mutation = {};
const options = { versionInToken: true, ...mutation };

let link: Link = { linked: false, version: 0 };
const requests: [Request | null, Request | null] = [null, null];
let savedStale = false;

export const send = (slot: 0 | 1, linked: boolean) => {
  if (link.version < 3) requests[slot] ??= { seen: link, linked };
};

export const save = (slot: 0 | 1) => {
  const request = requests[slot];
  if (!request) return;
  requests[slot] = null;
  const { seen, linked } = request;
  if (seen.linked !== link.linked || linked === link.linked) return;
  if (options.versionInToken && seen.version !== link.version) return;
  savedStale ||= seen.version !== link.version;
  link = { linked, version: link.version + 1 };
};

export const noStaleChange = () => !savedStale;
