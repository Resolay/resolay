const mutation = {};
const options = { keepPicture: true, ...mutation };

let readOrder = "ABC";
let shown = readOrder;
let pickedUp = "";
let anchor = "";
let sent = "";
let active = false;

export const begin = () => {
  if (pickedUp !== "") return;
  pickedUp = shown;
  active = true;
};

export const read = (reversed: boolean) => {
  readOrder = reversed ? "CBA" : "ABC";
  if (!active || !options.keepPicture) shown = readOrder;
};

export const markGap = () => {
  if (active) anchor = pickedUp === "ABC" ? "A" : "C";
};

export const drop = () => {
  if (!active || anchor === "") return;
  sent = shown === "ABC" ? "A" : "C";
  active = false;
  shown = readOrder;
};

export const picturedGapStays = () => sent === "" || sent === anchor;
