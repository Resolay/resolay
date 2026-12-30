const mutation = {};
const options = { separateReads: true, ...mutation };

let departed = false;
let openingAnswered = false;
let departureAnswered = false;
let shown = "";

export const removeRow = () => {
  if (departed) return;
  departed = true;
  shown = "";
};

export const answerOpeningRead = () => {
  if (openingAnswered) return;
  openingAnswered = true;
  if (departed && !options.separateReads) shown = "opening";
};

export const answerDepartureRead = () => {
  if (!departed || departureAnswered) return;
  departureAnswered = true;
  shown = "departure";
};

export const departureUsesItsOwnAnswer = () =>
  !departed || shown === (departureAnswered ? "departure" : "");
