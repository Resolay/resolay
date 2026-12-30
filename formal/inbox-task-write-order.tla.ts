const mutation = {};
const options = { ordered: true, ...mutation };
type Write = { id: 0 | 1; read: boolean };

let writes: Write[] = [];
let queued: Write[] = [];
let inFlight: Write[] = [];
let latestRead: boolean | null = null;
let storedRead: boolean | null = null;

const request = (read: boolean) => {
  if (writes.length === 2) return;
  const write = { id: writes.length as Write["id"], read };
  writes = [...writes, write];
  latestRead = read;
  if (!options.ordered || inFlight.length === 0)
    inFlight = [...inFlight, write];
  else queued = [...queued, write];
};

export const markRead = () => request(true);
export const markUnread = () => request(false);
export const settle = (id: Write["id"]) => {
  const write = inFlight.find((each) => each.id === id);
  if (!write) return;
  inFlight = inFlight.filter((each) => each.id !== id);
  storedRead = write.read;
  if (options.ordered && inFlight.length === 0 && queued.length > 0) {
    const [next, ...remaining] = queued;
    if (next) inFlight = [next];
    queued = remaining;
  }
};

export const lastChoiceWins = () =>
  queued.length > 0 || inFlight.length > 0 || storedRead === latestRead;
