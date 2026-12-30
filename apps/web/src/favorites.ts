import { listFavoritesRoute } from "@resolay/schema";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "./api.ts";

export const favoritesQuery = queryOptions({
  queryKey: ["favorites"],
  queryFn: async ({ signal }) =>
    (
      await api.request(listFavoritesRoute, {
        query: { workspaceViews: "true" },
        signal,
      })
    ).data,
  refetchInterval: 30_000,
});

const channel = new BroadcastChannel("resolay-favorites");

export function followOtherTabs(client: QueryClient): () => void {
  const read = () => void client.invalidateQueries(favoritesQuery);
  channel.addEventListener("message", read);
  return () => channel.removeEventListener("message", read);
}

export function useFavoriteChange(target: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["favorites", target],
    mutationFn: (send: () => Promise<unknown>) => send(),
    onSettled: () => {
      channel.postMessage(null);
      return client.invalidateQueries(favoritesQuery);
    },
  });
}
