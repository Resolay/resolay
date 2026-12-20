import { isProblem } from "@resolay/sdk";
import {
  hashKey,
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { meQuery, myTasksQueryKey, shouldRetry } from "./api.ts";
import { serviceWorkerOn } from "./browser-push.ts";
import { connectivity } from "./connectivity.ts";
import { createAppRouter } from "./router.tsx";
import "./styles.css";

const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: shouldRetry, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (
        isProblem(error, "unauthenticated") &&
        query.queryHash !== hashKey(meQuery.queryKey)
      ) {
        queryClient.removeQueries({ queryKey: meQuery.queryKey });
        void router.invalidate();
      }
    },
  }),
  mutationCache: new MutationCache({
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: myTasksQueryKey,
        refetchType: "none",
      }),
  }),
});

const router = createAppRouter(queryClient);

window.addEventListener("online", () =>
  connectivity.observe({ kind: "browser-online" }),
);

if (serviceWorkerOn) void navigator.serviceWorker.register("/sw.js");

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
