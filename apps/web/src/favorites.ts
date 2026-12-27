import { type ActorId, listFavoritesRoute } from "@resolay/schema";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { api, meQuery } from "./api.ts";

export function favoritesCount(id?: ActorId, n?: number) {
  try {
    if (id && n !== undefined)
      localStorage.setItem(`resolay.favs.${id}`, `${n}`);
    const saved = id ? localStorage.getItem(`resolay.favs.${id}`) : null;
    return saved === null ? null : Number(saved);
  } catch {
    return null;
  }
}

export const favoritesQuery = queryOptions({
  queryKey: ["favorites"],
  queryFn: async ({ client, signal }) => {
    const { data } = await api.request(listFavoritesRoute, { signal });
    favoritesCount(client.getQueryData(meQuery.queryKey)?.id, data.length);
    return data;
  },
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
