type Writer = 0 | 1;

const mutation = {};
const options = { lockTeam: true, ...mutation };
const pending = [0, 0];
const positions = [12, 16];
let committed = 0;
let last = -1;

export const findGap = (writer: Writer) => {
  if (pending[writer] || positions[writer] < 8) return;
  if (options.lockTeam && pending.some(Boolean)) return;
  const left = Math.max(0, ...positions.filter((key) => key < 8));
  pending[writer] = (left + 8) / 2;
};

export const place = (writer: Writer) => {
  if (!pending[writer]) return;
  positions[writer] = pending[writer];
  pending[writer] = 0;
  last = writer;
  committed++;
};

export const lastWriterIsClosest = () =>
  committed < 2 || positions[last] > positions[1 - last];
