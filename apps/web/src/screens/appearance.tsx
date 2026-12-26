import { useSyncExternalStore } from "react";
import { SelectField } from "../ui/fields.tsx";

function subscribe(changed: () => void) {
  addEventListener("storage", changed);
  return () => removeEventListener("storage", changed);
}

export function Appearance() {
  return (
    <SelectField
      label="Appearance"
      value={useSyncExternalStore(
        subscribe,
        () => document.documentElement.dataset.appearance,
      )}
      onChange={(event) => {
        localStorage.setItem("resolay.appearance", event.currentTarget.value);
        dispatchEvent(new StorageEvent("storage"));
      }}
    >
      <option value="system">Same as the system</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </SelectField>
  );
}
