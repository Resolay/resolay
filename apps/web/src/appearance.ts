export function setAppearance(value: string): boolean {
  let saved = true;
  try {
    localStorage.setItem("resolay.appearance", value);
  } catch {
    saved = false;
  }
  dispatchEvent(
    new StorageEvent("storage", { key: "resolay.appearance", newValue: value }),
  );
  return saved;
}
