type Move = 0 | 1;
type State = "new" | "queued" | "sent" | "accepted" | "refused";

const mutation = {};
const options = { inOrder: true, ...mutation };
const steps: State[] = ["new", "new"];
let server = "ABCD";

function place(order: string, move: Move) {
  if (move === 0) return order === "ADBC" ? "ADCB" : "ACBD";
  return order === "ACBD" ? "ACDB" : "ADBC";
}

export const choose = (move: Move) => {
  if (steps[move] !== "new" || (move === 1 && steps[0] === "new")) return;
  steps[move] = "queued";
};

export const send = (move: Move) => {
  if (steps[move] !== "queued") return;
  if (
    options.inOrder &&
    move === 1 &&
    (steps[0] === "queued" || steps[0] === "sent")
  )
    return;
  steps[move] = "sent";
};

export const answer = (move: Move, accepted: boolean) => {
  if (steps[move] !== "sent") return;
  steps[move] = accepted ? "accepted" : "refused";
  if (accepted) server = place(server, move);
};

export const acceptedMovesKeepTheirOrder = () => {
  let expected = steps[0] === "accepted" ? place("ABCD", 0) : "ABCD";
  if (steps[1] === "accepted") expected = place(expected, 1);
  return server === expected;
};
