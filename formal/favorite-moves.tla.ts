type Favorite = 1 | 2 | 3;
type Move = { id: Favorite; beside: Favorite; seen: Favorite[] };

const mutation = {};
const options = { lockList: true, ...mutation };

const moves: [Move | null, Move | null] = [null, null];
let order: Favorite[] = [1, 2, 3];
let expected: Favorite[] = [1, 2, 3];
let holder: 0 | 1 | null = null;
let saved = 0;

function movedBefore(list: Favorite[], { id, beside }: Move): Favorite[] {
  if (id === beside) return list;
  const rest = list.filter((at) => at !== id);
  const place = rest.indexOf(beside);
  return [...rest.slice(0, place), id, ...rest.slice(place)];
}

export const readList = (tab: 0 | 1, id: Favorite, beside: Favorite) => {
  if (moves[tab] || (options.lockList && holder !== null)) return;
  holder = tab;
  moves[tab] = { id, beside, seen: order };
};

export const saveMove = (tab: 0 | 1) => {
  const move = moves[tab];
  if (!move || saved === 2) return;
  order = movedBefore(move.seen, move);
  expected = movedBefore(expected, move);
  moves[tab] = null;
  holder = null;
  saved += 1;
};

export const movesFollowOneAnother = () =>
  order.every((id, at) => id === expected[at]);
