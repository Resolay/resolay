const mutation = {};
const options = { keepNewer: true, ...mutation };

let typed = 0;
let draft = 0;
let sent = 0;
let saved = 0;

export const editTitle = () => {
  if (typed >= 3) return;
  typed += 1;
  draft = typed;
};

export const sendTitle = () => {
  if (sent !== 0 || draft === 0) return;
  sent = draft;
};

export const receiveTitle = (accepted: boolean) => {
  if (sent === 0) return;
  if (accepted) {
    saved = sent;
    if (!options.keepNewer || sent === draft) draft = 0;
  }
  sent = 0;
};

export const latestTitleIsKept = () => typed === Math.max(draft, saved);
