import {
  type CreateFavorite,
  createFavoriteRoute,
  deleteFavoriteRoute,
} from "@resolay/schema";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api.ts";
import { favoritesQuery, useFavoriteChange } from "../favorites.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { StarIcon } from "./icons.tsx";

export function FavoriteButton({ type, id }: CreateFavorite) {
  const { data: favorites } = useQuery(favoritesQuery);
  const { error, isPending, mutate } = useFavoriteChange();
  const favorite = favorites?.find(
    (each) => each.type === type && each.targetId === id,
  );
  const label = favorite ? "Remove from favorites" : "Add to favorites";
  const change = () =>
    favorite
      ? api.request(deleteFavoriteRoute, { params: { id: favorite.id } })
      : api.request(createFavoriteRoute, { body: { type, id } });
  const toggle = () => isPending || mutate(change);
  usePageCommands("Favorites", () =>
    favorites ? [{ id: "favorite", label, run: () => void toggle() }] : [],
  );
  return favorites ? (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={() => toggle()}
        className="grid size-8 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
      >
        <StarIcon filled={favorite !== undefined} />
      </button>
      <ErrorAlert error={error} />
    </>
  ) : null;
}
