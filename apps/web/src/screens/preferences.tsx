import { updateMeRoute } from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRef, useSyncExternalStore } from "react";
import { actorsQuery, api, meQuery } from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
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
  const input = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const update = useMutation({
    mutationFn: (displayName: string) =>
      api.request(updateMeRoute, { body: { displayName } }),
    onSuccess: ({ displayName }) => {
      if (input.current) input.current.value = displayName;
      queryClient.setQueryData(
        meQuery.queryKey,
        (current) => current && { ...current, displayName },
      );
      void queryClient.invalidateQueries({ queryKey: actorsQuery.queryKey });
    },
  });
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
          update.mutate(textOf(new FormData(event.currentTarget), "name"));
        }}
      >
        <TextField
          ref={input}
          label="Name"
          name="name"
          maxLength={100}
          defaultValue={me.displayName}
          error={error}
        />
        {!error && <ErrorAlert error={update.error} />}
        <Button
          type="submit"
          variant="primary"
          className="justify-self-start"
          disabled={update.isPending}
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
          localStorage.setItem("resolay.appearance", event.currentTarget.value);
          dispatchEvent(new StorageEvent("storage"));
        }}
      >
        <option value="system">Same as the system</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </SelectField>
    </div>
  );
}
