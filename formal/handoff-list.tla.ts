const mutation = {};
const readOptions = { rereadNote: false, ...mutation };

let version = 1;
let note: number | null = 1;
let selected: { version: number; note: number | null } | null = null;
let returned: number | null = null;
let finished = false;

export const selectPage = () => {
  if (selected === null) selected = { version, note };
};

export const handOff = () => {
  if (version === 1) {
    version = 2;
    note = 2;
  }
};

export const editNote = () => {
  if (note === version) note = version + 2;
};

export const deleteNote = () => {
  if (note !== null) note = null;
};

export const answerPage = () => {
  if (selected === null || finished) return;
  returned =
    readOptions.rereadNote && selected.version !== version
      ? note
      : selected.note;
  finished = true;
};

export const noteMatchesPageSnapshot = () =>
  !finished || (selected !== null && returned === selected.note);
