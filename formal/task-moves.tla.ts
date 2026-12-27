type Writer = 0 | 1;
type Reservation = { first: number; size: number };

const mutation = {};
const options = { holdProject: true, ...mutation };

let nextNumber = 1;
const reservations: (Reservation | null)[] = [null, null];
const finished = [false, false];
const aliases: number[] = [];

export const reserve = (writer: Writer, size: 1 | 3) => {
  if (finished[writer] || reservations[writer]) return;
  if (options.holdProject && reservations.some((row) => row !== null)) return;
  reservations[writer] = { first: nextNumber, size };
};

export const commit = (writer: Writer) => {
  const reservation = reservations[writer];
  if (!reservation) return;
  for (let i = 0; i < reservation.size; i++) {
    aliases.push(reservation.first + i);
  }
  nextNumber = reservation.first + reservation.size;
  reservations[writer] = null;
  finished[writer] = true;
};

export const rollback = (writer: Writer) => {
  if (!reservations[writer]) return;
  reservations[writer] = null;
  finished[writer] = true;
};

export const aliasesFollowCommitOrder = () =>
  nextNumber === aliases.length + 1 &&
  aliases.every((number, index) => number === index + 1);
