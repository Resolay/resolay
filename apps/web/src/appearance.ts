export function setAppearance(value: string) {
  localStorage.setItem("resolay.appearance", value);
  dispatchEvent(new StorageEvent("storage"));
}
