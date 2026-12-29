const mutation = {};
const options = { compareText: true, ...mutation };

let version = 0;
let text = 0;
let shown = 0;
let expected = 0;
let refused = false;
let saved = false;
let replaced = 0;

export const changeProperty = () => {
  if (version < 3) version++;
};

export const changeText = () => {
  if (version >= 3 || saved) return;
  version++;
  text++;
};

export const save = () => {
  if (saved || refused) return;
  if (expected !== version) {
    refused = true;
    return;
  }
  replaced = text;
  saved = true;
};

export const readAfterRefusal = () => {
  if (refused && (!options.compareText || text === shown)) {
    expected = version;
    refused = false;
  }
};

export const keepAfterSeeing = () => {
  if (saved || !refused || text === shown) return;
  shown = text;
  expected = version;
  refused = false;
};

export const writesReplaceOnlyShownText = () => !saved || shown === replaced;
