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
import {
  checkTheSession,
  meQuery,
  myTasksQueryKey,
  readTeamsAgainWhenNotFound,
  shouldRetry,
} from "./api.ts";
import {
  forgetAuditDenialForOtherUser,
  handleAuditQueryError,
  refreshRoleWhenForbidden,
} from "./audit-access.ts";
import { serviceWorkerOn } from "./browser-push.ts";
import { forgetCommentDrafts } from "./comment-draft.ts";
import { forgetComposeDraft } from "./compose-draft.ts";
import { connectivity } from "./connectivity.ts";
import {
  readAfterReconnect,
  readAgainUnderControl,
  rememberRead,
} from "./follow-changes.ts";
import { takeControl } from "./offline.ts";
import { createAppRouter } from "./router.tsx";
import { startOverWhenTold } from "./session-tabs.ts";
import { forgetUnsent } from "./unsent.ts";
import "./styles.css";

const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: shouldRetry,
      networkMode: "always",
      persister: rememberRead,
    },
    mutations: { networkMode: "always" },
  },
  queryCache: new QueryCache({
    onSuccess: (data, query) => {
      if (query.queryHash === hashKey(meQuery.queryKey)) {
        const userId = (data as { id: string }).id;
        forgetAuditDenialForOtherUser(queryClient, userId);
        forgetCommentDrafts(userId);
        forgetComposeDraft(userId);
        forgetUnsent(userId);
      }
    },
    onError: (error, query) => {
      handleAuditQueryError(queryClient, error, query.queryKey);
      refreshRoleWhenForbidden(queryClient, error, query.queryKey);
      readTeamsAgainWhenNotFound(queryClient, error);
    },
  }),
  mutationCache: new MutationCache({
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: myTasksQueryKey,
        refetchType: "none",
      }),
    onError: (error) => {
      refreshRoleWhenForbidden(queryClient, error);
      readTeamsAgainWhenNotFound(queryClient, error);
    },
  }),
});

startOverWhenTold((nextPerson) => {
  app.unmount();
  queryClient.clear();
  forgetComposeDraft(nextPerson);
  forgetCommentDrafts(nextPerson);
  forgetUnsent(nextPerson);
}, checkTheSession);

const router = createAppRouter(queryClient);
readAfterReconnect(queryClient);

window.addEventListener("online", () =>
  connectivity.observe({ kind: "browser-online" }),
);

if (serviceWorkerOn) {
  const { serviceWorker } = navigator;
  void serviceWorker.register("/sw.js");
  if (!serviceWorker.controller) {
    const [visit] = performance.getEntriesByType("navigation");
    const reloaded =
      visit instanceof PerformanceNavigationTiming && visit.type === "reload";
    if (!reloaded) {
      serviceWorker.addEventListener(
        "controllerchange",
        () => void readAgainUnderControl(queryClient).catch(() => {}),
        { once: true },
      );
      void serviceWorker.ready.then(({ active }) => {
        if (!serviceWorker.controller) active?.postMessage(takeControl);
      });
    }
  }
}

const reload = document.getElementById("reload");
if (reload) reload.onclick = () => location.reload();
const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

const app = createRoot(root);
app.render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
