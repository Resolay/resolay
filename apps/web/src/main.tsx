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
import { meQuery, myTasksQueryKey, personChanged, shouldRetry } from "./api.ts";
import {
  auditAccessDeniedKey,
  forgetAuditDenialForOtherUser,
  handleAuditQueryError,
  refreshRoleWhenForbidden,
} from "./audit-access.ts";
import { serviceWorkerOn } from "./browser-push.ts";
import { connectivity } from "./connectivity.ts";
import { createAppRouter } from "./router.tsx";
import {
  startOverWhenTheSessionChanges,
  tellOtherTabs,
} from "./session-tabs.ts";
import "./styles.css";

const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: shouldRetry, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
  queryCache: new QueryCache({
    onSuccess: (data, query) => {
      if (query.queryHash === hashKey(meQuery.queryKey)) {
        forgetAuditDenialForOtherUser(queryClient, (data as { id: string }).id);
      }
    },
    onError: (error, query) => {
      if (isProblem(error, "unauthenticated"))
        queryClient.setQueryData(auditAccessDeniedKey, null);
      handleAuditQueryError(queryClient, error, query.queryKey);
      refreshRoleWhenForbidden(queryClient, error, query.queryKey);
      if (
        isProblem(error, "unauthenticated") &&
        query.queryHash !== hashKey(meQuery.queryKey)
      ) {
        queryClient.removeQueries({ queryKey: meQuery.queryKey });
        tellOtherTabs("check");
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
    onError: (error) => refreshRoleWhenForbidden(queryClient, error),
  }),
});

const router = createAppRouter(queryClient);

window.addEventListener("online", () =>
  connectivity.observe({ kind: "browser-online" }),
);

if (serviceWorkerOn) void navigator.serviceWorker.register("/sw.js");

const container = document.getElementById("root");
if (!container) throw new Error("index.html has no #root element");

const root = createRoot(container);

startOverWhenTheSessionChanges({
  forgetThePerson: () => {
    root.unmount();
    queryClient.clear();
  },
  personChanged: () => personChanged(queryClient),
});
tellOtherTabs("check");

root.render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
