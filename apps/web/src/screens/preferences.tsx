import { updateMeRoute } from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRef, useState, useSyncExternalStore } from "react";
import { actorsQuery, api, meQuery } from "../api.ts";
import { fieldErrors } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";

function subscribe(changed: () => void) {
  addEventListener("storage", changed);
  return () => removeEventListener("storage", changed);
}

export function PreferencesScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  const [name, setName] = useState(me.displayName);
  const [appearanceSaved, setAppearanceSaved] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: (displayName: string) =>
      api.request(updateMeRoute, { body: { displayName } }),
    onSuccess: ({ displayName }) => {
      setName(displayName);
      queryClient.setQueryData(
        meQuery.queryKey,
        (current) => current && { ...current, displayName },
      );
      void queryClient.invalidateQueries({ queryKey: actorsQuery.queryKey });
      input.current?.focus();
    },
  });
  const unchanged = name === me.displayName;
  const error = fieldErrors(update.error).get("/displayName");
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Preferences</h1>
      </header>
      <form
        className="grid max-w-md gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (unchanged || update.isPending) return;
          update.mutate(name);
        }}
      >
        <TextField
          ref={input}
          label="Name"
          name="name"
          readOnly={update.isPending}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          error={error}
        />
        {!error && <ErrorAlert error={update.error} />}
        <Button
          type="submit"
          variant="primary"
          className="justify-self-start"
          disabled={unchanged}
          aria-disabled={update.isPending || undefined}
        >
          Save
        </Button>
      </form>
      <SelectField
        label="Appearance"
        value={useSyncExternalStore(
          subscribe,
          () => document.documentElement.dataset.appearance,
        )}
        onChange={(event) => {
          const { value } = event.currentTarget;
          try {
            localStorage.setItem("resolay.appearance", value);
            setAppearanceSaved(true);
          } catch {
            setAppearanceSaved(false);
          }
          dispatchEvent(
            new StorageEvent("storage", {
              key: "resolay.appearance",
              newValue: value,
            }),
          );
        }}
      >
        <option value="system">Same as the system</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </SelectField>
      {appearanceSaved ? null : (
        <p role="status" className="-mt-8 text-xs text-ink-muted">
          Could not save this choice. It applies to this page only.
        </p>
      )}
    </div>
  );
}
