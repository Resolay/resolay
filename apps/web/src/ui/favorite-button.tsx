import {
  type CreateFavorite,
  createFavoriteRoute,
  deleteFavoriteRoute,
} from "@resolay/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api.ts";
import { favoritesQuery, useFavoriteChange } from "../favorites.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { StarIcon } from "./icons.tsx";
import { useOnline } from "./use-online.ts";

export function useFavorite(type: CreateFavorite["type"], id: string) {
  const { data: favorites } = useQuery(favoritesQuery);
  const { error, isPending, mutate } = useFavoriteChange(id);
  const client = useQueryClient();
  const online = useOnline();
  const favorite = favorites?.find(
    (each) => each.type === type && each.targetId === id,
  );
  const label = favorite ? "Remove from favorites" : "Add to favorites";
  const toggle = () =>
    client.isMutating({ mutationKey: ["favorites", id] }) ||
    mutate(() =>
      favorite
        ? api.request(deleteFavoriteRoute, { params: { id: favorite.id } })
        : api.request(createFavoriteRoute, { body: { type, id } }),
    );
  usePageCommands("Favorites", () =>
    favorites && online
      ? [{ id: "favorite", label, run: () => void toggle() }]
      : [],
  );
  const star = favorites && (
    <button
      type="button"
      aria-label={label}
      aria-busy={isPending}
      title={label}
      disabled={!online}
      onClick={toggle}
      className="grid size-8 shrink-0 place-items-center rounded-md text-ink-muted not-disabled:hover:bg-hover not-disabled:hover:text-ink disabled:opacity-50"
    >
      <StarIcon filled={favorite !== undefined} />
    </button>
  );
  return { star, alert: <ErrorAlert error={error} /> };
}
