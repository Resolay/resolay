type Admin = "first" | "second";
type Field = "label" | "events" | "teams";
type Value = "original" | Admin;
type Values = Record<Field, Value>;
type Form = {
  changed: Field;
  opened: Values;
  current: Values | null;
  saved: boolean;
};

const mutation = {};
const formOptions = { sendOpenedValues: false, ...mutation };

let stored: Values = {
  label: "original",
  events: "original",
  teams: "original",
};
const forms: Record<Admin, Form | null> = { first: null, second: null };
let overwritten: { field: Field; storedWhenRead: boolean } | null = null;

export const openForm = (admin: Admin, changed: Field) => {
  if (forms[admin]) return;
  forms[admin] = { changed, opened: stored, current: null, saved: false };
};

export const readCurrent = (admin: Admin) => {
  const form = forms[admin];
  if (!form || form.current) return;
  forms[admin] = { ...form, current: stored };
};

export const commitSave = (admin: Admin) => {
  const form = forms[admin];
  if (!form?.current || form.saved) return;
  const { changed, opened, current } = form;
  const before = stored;
  const kept = formOptions.sendOpenedValues
    ? opened
    : changed === "label"
      ? before
      : { ...current, label: before.label };
  stored = { ...kept, [changed]: admin };
  for (const field of ["label", "events", "teams"] as const) {
    if (field === changed || stored[field] === before[field]) continue;
    overwritten = { field, storedWhenRead: current[field] === before[field] };
  }
  forms[admin] = { ...form, saved: true };
};

export const otherFieldsStay = () =>
  overwritten === null ||
  (overwritten.field !== "label" && !overwritten.storedWhenRead);
