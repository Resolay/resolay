import {
  type ActivityQuery,
  type ActorId,
  type DiscussionComment,
  type EventSeq,
  getAdminOAuthClientRoute,
  getAgentRoute,
  getAgentWebhookRoute,
  getAuthPolicyRoute,
  getGitHubConnectionRoute,
  getNotificationSettingsRoute,
  getOAuthClientApprovalRoute,
  getOAuthClientPolicyRoute,
  getOAuthConsentRoute,
  getOutcomeRoute,
  getProjectRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  getTotpRoute,
  getViewRoute,
  getWebhookRoute,
  getWorkspaceRoute,
  instanceRoute,
  type ListedTask,
  listActivityRoute,
  listActorsRoute,
  listAdminOAuthClientsRoute,
  listAgentOAuthGrantsRoute,
  listAgentsRoute,
  listAgentTokensRoute,
  listAuditEntriesRoute,
  listAuditEntryTypesRoute,
  listConnectionEventsRoute,
  listDeletedTeamsRoute,
  listDeliveriesRoute,
  listIdentitiesRoute,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  listInvitesRoute,
  listJoinableTeamsRoute,
  listLabelGroupsRoute,
  listLabelsRoute,
  listMyChatIntegrationsRoute,
  listNotificationsRoute,
  listOAuthClientApprovalsRoute,
  listOAuthGrantsRoute,
  listOutcomeNoticesRoute,
  listOutcomesRoute,
  listProjectChatIntegrationsRoute,
  listProjectMembersRoute,
  listProjectsRoute,
  listPushSubscriptionsRoute,
  listStatusesRoute,
  listTaskSpansRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  listTemplatesRoute,
  listTokensRoute,
  listUsersRoute,
  listViewPreferencesRoute,
  listViewsRoute,
  listWebhooksRoute,
  logoutRoute,
  meRoute,
  type Notification,
  type OutcomeId,
  type OutcomeState,
  type Project,
  type ProjectId,
  ProjectKey,
  previewInviteRoute,
  previewSignInLinkRoute,
  problemType,
  removeProjectMemberRoute,
  type SavedView,
  setTaskArchiveStateRoute,
  type Task,
  type TaskDetail,
  TaskField,
  type TaskId,
  type TaskIdentifier,
  TaskListPage,
  type TaskSort,
  type TaskSpan,
  type TeamViewType,
  type UpdateTask,
  type User,
  updateTaskRoute,
  type WebhookId,
} from "@resolay/schema";
import {
  createClient,
  idempotencyKey,
  isProblem,
  ProblemError,
} from "@resolay/sdk";
import {
  hashKey,
  infiniteQueryOptions,
  type PlaceholderDataFunction,
  type QueryClient,
  type QueryFunctionContext,
  type QueryKey,
  queryOptions,
} from "@tanstack/react-query";
import type { AuditEntriesQuery } from "./audit-log.ts";
import {
  connectivity,
  evidenceOf,
  workerSavesTheRequest,
} from "./connectivity.ts";
import {
  type Display,
  type DisplayView,
  showsHandoffLine,
  sortOf,
  taskSort,
} from "./display-options.ts";
import {
  type OutcomeNotice,
  unreadBadgeOf,
  unreadBadgePageSize,
  unreadCountOf,
} from "./inbox.ts";
import { type MyTasksView, myTasksRequests } from "./my-tasks.ts";
import {
  changesSession,
  liveOnlyHeader,
  offlineRuleFor,
  readJson,
  savedAnswerReasonOf,
  sessionRefused,
  type TeamHandover,
  teamListSaveLimit,
} from "./offline.ts";
import {
  outcomeDetailKey,
  outcomeListsKey,
  outcomeTasksKey,
  readOutcome,
  readOutcomes,
} from "./outcome-cache.ts";
import { pendingTeams, retirePendingTeams } from "./pending-teams.ts";
import {
  displayOf,
  isKnownList,
  isKnownView,
  viewTextOf,
} from "./saved-view.ts";
import {
  confirmedPerson,
  confirmThePerson,
  currentSession,
  endSession,
  replaceSession,
  startingOver,
} from "./session-tabs.ts";
import { type AxisDays, clock, startOfAxis } from "./task-axis.ts";
import { mergeInSortOrder, teamViews, uniqueById } from "./task-list.ts";
import {
  keepingANewerShownTask,
  keepingNewerShownTasks,
  withNewerVersions,
} from "./task-writes.ts";
import type { ShownTotpStatus } from "./two-factor.ts";
import { deliveriesPageSize, olderDeliveriesBefore } from "./webhooks.ts";

export const offlineMessage = "You're offline. This change was not saved.";

export const serverNotRespondingMessage =
  "Resolay isn't responding. Showing saved data.";

function requestAsSent(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Request {
  return new Request(
    input instanceof Request ? input : new URL(input, location.href),
    init,
  );
}

function controllingWorker(): ServiceWorker | null {
  return navigator.serviceWorker?.controller ?? null;
}

export async function checkTheSession(
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<boolean> {
  const me: { id?: unknown } | null = await fetch(
    requestAsSent(meRoute.path, { signal }),
  )
    .then((answer) =>
      savedAnswerReasonOf(answer) === null ? answer.json() : null,
    )
    .catch(() => null);
  startingOver.signal.throwIfAborted();
  if (typeof me?.id !== "string") return false;
  confirmThePerson(me.id);
  replaceSession();
  return true;
}

function firstAborted(signals: AbortSignal[]): Promise<void> {
  const first = AbortSignal.any(signals);
  return new Promise((resolve) => {
    if (first.aborted) resolve();
    first.addEventListener("abort", () => resolve());
  });
}

export const networkFailures = new WeakSet<Error>();
export const savedReads = new WeakSet<AbortSignal>();

const keepaliveBodyLimit = 48 * 1024;
const keepaliveBudget = 64 * 1024;
let keepaliveBytesInFlight = 0;

async function sendWrite(request: Request, body: RequestInit["body"]) {
  const bytes =
    request.body === null
      ? 0
      : typeof body === "string"
        ? new Blob([body]).size
        : Infinity;
  if (bytes > keepaliveBodyLimit) return fetch(request);
  keepaliveBytesInFlight += bytes;
  const mayExceedBudget = bytes > 0 && keepaliveBytesInFlight > keepaliveBudget;
  try {
    return await fetch(request, {
      keepalive: true,
      ...(typeof body === "string" && { body }),
    });
  } catch (error) {
    if (
      !mayExceedBudget ||
      !(error instanceof TypeError) ||
      request.signal.aborted
    )
      throw error;
    startingOver.signal.throwIfAborted();
    return fetch(request, { keepalive: false });
  } finally {
    keepaliveBytesInFlight -= bytes;
  }
}

export const apiFetch: typeof fetch = async (input, init) => {
  startingOver.signal.throwIfAborted();
  const session = currentSession();
  const request = requestAsSent(input, init);
  const { searchParams } = new URL(request.url);
  if (searchParams.get("handoffLine") === "true" || searchParams.has("q"))
    request.headers.set(liveOnlyHeader, "true");
  const person = confirmedPerson();
  if (person !== undefined && !request.url.endsWith(logoutRoute.path))
    request.headers.set("Resolay-Expected-User", person);
  const isWrite = request.method !== "GET";
  if (isWrite && connectivity.current() === "offline") {
    throw new Error(offlineMessage);
  }
  const workerWhenSent = controllingWorker();
  const workerSaves =
    workerWhenSent !== null && workerSavesTheRequest(request, location.origin);
  const sent = connectivity.requestSent();
  let response: Response;
  try {
    response = isWrite
      ? await sendWrite(request, init?.body)
      : await fetch(request);
  } catch (error) {
    if (!(error instanceof TypeError) || request.signal.aborted) throw error;
    networkFailures.add(error);
    connectivity.observe({ kind: "network-failure", request: sent });
    throw isWrite ? new Error(offlineMessage) : error;
  }
  if (init?.signal && savedAnswerReasonOf(response))
    savedReads.add(init.signal);
  connectivity.observe(
    evidenceOf(response, {
      request: sent,
      answeredByTheSavingWorker:
        workerSaves && controllingWorker() === workerWhenSent,
    }),
  );
  startingOver.signal.throwIfAborted();
  if (response.status !== 401 && response.status !== 409) return response;
  const type = (await readJson(response))?.type;
  if (type === problemType("session-user-changed"))
    await checkTheSession(request.signal);
  if (
    person === undefined ||
    response.status !== 401 ||
    !sessionRefused(request, type) ||
    new URL(request.url).origin !== location.origin
  )
    return response;
  if (session === currentSession() && !session.ended) {
    const newlySaved = offlineRuleFor(request)?.kind === "team";
    if ((!workerSaves || newlySaved) && !changesSession(request))
      workerWhenSent?.postMessage(type);
    void checkTheSession().catch(() => {});
  }
  endSession(session);
  if (isWrite) return response;
  await firstAborted([
    session.replaced.signal,
    request.signal,
    startingOver.signal,
  ]);
  return apiFetch(input, init);
};

export function onMismatch(response: Response) {
  if (globalThis.document && savedAnswerReasonOf(response) === null)
    document.getElementById("server-update")?.removeAttribute("hidden");
}

export const api = createClient({ fetch: apiFetch, onMismatch });

const liveTasks = createClient({
  onMismatch,
  fetch: apiFetch,
  headers: { [liveOnlyHeader]: "true" },
});

export function exactTaskQuery(
  userId: ActorId,
  ref: TaskIdentifier | undefined,
) {
  return queryOptions({
    queryKey: ["tasks", "exact", userId, ref],
    queryFn: async ({ signal }) => {
      if (!ref) return null;
      try {
        return await liveTasks.request(getTaskRoute, {
          params: { ref },
          signal,
        });
      } catch (error) {
        if (!isProblem(error, "not-found")) throw error;
        return null;
      }
    },
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}

export const instanceQuery = queryOptions({
  queryKey: ["instance"],
  queryFn: ({ signal }) => api.request(instanceRoute, { signal }),
});

export const workspaceQuery = queryOptions({
  queryKey: ["workspace"],
  queryFn: ({ signal }) => api.request(getWorkspaceRoute, { signal }),
});

export const authPolicyQuery = queryOptions({
  queryKey: ["auth-policy"],
  queryFn: ({ signal }) => api.request(getAuthPolicyRoute, { signal }),
  staleTime: Number.POSITIVE_INFINITY,
});

async function readMe(signal: AbortSignal) {
  const me = await api.request(meRoute, { signal });
  confirmThePerson(me.id);
  return me;
}

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async ({ signal }): Promise<User> => {
    const me = await readMe(signal);
    if (me.kind !== "human") {
      throw new Error("The web app signs in people, not agents.");
    }
    return me;
  },
});

function clientNotingSavedAnswers(
  readSaved: (saved: Response) => Response | Promise<Response> = (saved) =>
    saved,
) {
  const answers = { saved: false };
  const client = createClient({
    onMismatch,
    fetch: async (input, init) => {
      const response = await apiFetch(input, init);
      if (savedAnswerReasonOf(response) === null) return response;
      answers.saved = true;
      return readSaved(response);
    },
  });
  return { answers, client };
}

async function savedTeamsPage(saved: Response) {
  const page: { data: object[] } = await saved.json();
  return Response.json(
    {
      ...page,
      data: page.data.map((team) => ({ visibility: "private", ...team })),
    },
    saved,
  );
}

export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: async ({ signal, client }) => {
    const pending = pendingTeams(client);
    const { answers, client: listClient } =
      clientNotingSavedAnswers(savedTeamsPage);
    const teams = await listClient.requestAll(listProjectsRoute, {
      query: { limit: 200 },
      signal,
    });
    if (!answers.saved) {
      retirePendingTeams(client, pending);
      return teams;
    }
    const cached = client.getQueryData<Project[]>(["projects"]) ?? [];
    const currentPending = pendingTeams(client);
    return [
      ...teams,
      ...cached.filter(
        (team) =>
          currentPending.has(team.id) &&
          !teams.some((item) => item.id === team.id),
      ),
    ];
  },
});

export function readTeamsAgainWhenNotFound(
  client: QueryClient,
  error: unknown,
): void {
  if (!isProblem(error, "not-found")) return;
  void client.invalidateQueries({
    queryKey: projectsQuery.queryKey,
    exact: true,
  });
}

export async function removeMember(key: ProjectKey, actorId: ActorId) {
  await api.request(removeProjectMemberRoute, { params: { key, actorId } });
  if (actorId === confirmedPerson())
    controllingWorker()?.postMessage({ forget: `${key}-` });
}

export const joinableTeamsQuery = queryOptions({
  queryKey: ["joinable-teams"],
  queryFn: ({ signal }) =>
    api.requestAll(listJoinableTeamsRoute, { query: { limit: 200 }, signal }),
});

export const deletedTeamsQuery = queryOptions({
  queryKey: ["deleted-teams"],
  queryFn: ({ signal }) =>
    api
      .requestAll(listDeletedTeamsRoute, { query: { limit: 200 }, signal })
      .catch((error: unknown) => {
        if (isProblem(error) && [403, 404].includes(error.status)) return [];
        throw error;
      }),
});

const readStatuses =
  (client: typeof api, scope?: string) => (key: ProjectKey) =>
    queryOptions({
      queryKey: ["projects", key, "statuses", ...(scope ? [scope] : [])],
      ...(scope && { gcTime: 0 }),
      queryFn: async ({ signal }) =>
        (await client.request(listStatusesRoute, { params: { key }, signal }))
          .data,
    });

export const statusesQuery = readStatuses(api);
export const workspaceStatusesQuery = (scope: string) =>
  readStatuses(workspaceReads, scope);

export const myTasksQueryKey = ["tasks", "my-tasks"] as const;
const rowContext = "true";
const withoutArchived = (rows: ListedTask[]) =>
  rows.filter((task) => task.archivedAt === null);

const handed = { holder: "me", waiting: "true", handoffLine: "true" } as const;
const handedToMe = (signal: AbortSignal, q?: string) =>
  api
    .request(listTasksRoute, {
      query: { ...handed, sort: "holderSince", limit: 200, rowContext, q },
      signal,
    })
    .then(({ data }) =>
      data.filter(
        ({ lastHandoff, holderSince }) =>
          lastHandoff?.text && lastHandoff.at === holderSince,
      ),
    )
    .catch(() => []);

export function myTasksQuery(view: MyTasksView, display: Display, q?: string) {
  const requests = myTasksRequests(view, display, q);
  const sort = sortOf[display.viewOrdering];
  return queryOptions({
    queryKey: [...myTasksQueryKey, requests],
    queryFn: keepingNewerShownTasks(async ({ signal }) => {
      const lists = await Promise.all([
        ...(requests.length > 1 ? [handedToMe(signal, q)] : []),
        ...requests.map((query) =>
          api.requestAll(listTasksRoute, {
            query: { ...query, limit: 200, rowContext },
            signal,
          }),
        ),
      ]);
      const [only] = lists;
      return lists.length === 1 && only !== undefined
        ? uniqueById(only)
        : mergeInSortOrder(lists, sort);
    }),
    select: withoutArchived,
  });
}

function listScope(key: QueryKey) {
  return hashKey(
    key[1] === "project"
      ? [...key.slice(0, 3), ...key.slice(4, -1)]
      : key.slice(0, -1),
  );
}

function taskListKey(queryKey: QueryKey) {
  const scope = listScope(queryKey);
  const placeholderData: PlaceholderDataFunction<ListedTask[]> = (
    rows,
    query,
  ) => (query && listScope(query.queryKey) === scope ? rows : undefined);
  return { queryKey, placeholderData };
}

const manualReads = {
  refetchOnWindowFocus: "always",
  refetchOnMount: "always",
  refetchOnReconnect: "always",
} as const;

const listReadings = new Map<string, { began: number; session: object }>();

function teamListParams(
  project: ProjectKey,
  sort: TaskSort,
  viewType: TeamViewType,
) {
  const types = teamViews[viewType].types;
  return {
    project,
    sort,
    limit: 200,
    rowContext,
    ...(types && { statusType: [...types] }),
  } as const;
}

export function projectTasksQuery(
  key: ProjectKey,
  sort: TaskSort,
  withHandoff = false,
  q?: string,
  viewType: TeamViewType = "allTasks",
) {
  const handoffLine = withHandoff ? "true" : undefined;
  const scope = [key, sort, viewType, q];
  return queryOptions({
    ...taskListKey(["tasks", "project", ...scope, handoffLine]),
    ...(sort === "manual" && manualReads),
    ...(withHandoff && { staleTime: 0 }),
    queryFn: keepingNewerShownTasks(async ({ signal, queryKey }) => {
      const reading = { began: Date.now(), session: currentSession() };
      const rows = uniqueById(
        await api.requestAll(listTasksRoute, {
          query: {
            ...teamListParams(key, sort, viewType),
            handoffLine,
            q,
          },
          signal,
        }),
      );
      if (!q) listReadings.set(hashKey(queryKey), reading);
      return rows;
    }),
    select: withoutArchived,
  });
}

export function handOverTeam(
  client: QueryClient,
  view: Extract<DisplayView, { project: ProjectKey }>,
  sort: TaskSort,
): void {
  const { project: team, viewType } = view;
  const { queryKey } = projectTasksQuery(
    team,
    sort,
    false,
    undefined,
    viewType,
  );
  const cached = client.getQueryData(queryKey);
  const reading = listReadings.get(hashKey(queryKey));
  const person = confirmedPerson();
  if (!cached || !person || reading?.session !== currentSession()) return;
  const rows = withoutArchived(cached);
  const read = (query: { queryKey: QueryKey }): unknown =>
    client.getQueryData(query.queryKey);
  const ofTeam = `project=${team}`;
  const list = new URLSearchParams();
  for (const [name, value] of Object.entries(
    teamListParams(team, sort, viewType),
  ))
    for (const item of [value].flat()) list.append(name, String(item));
  const display = `/api/v1/view-preferences?viewType=${viewType}&${ofTeam}`;
  const message: TeamHandover = {
    team,
    person,
    began: reading.began,
    shown: [
      [`/api/v1/tasks?${list}`, rows.length > teamListSaveLimit ? null : rows],
      [display, read(viewPreferencesQuery(view))],
    ],
    needed: [
      [`/api/v1/projects/${team}/statuses`, read(statusesQuery(team))],
      [`/api/v1/projects/${team}/members?limit=200`, read(membersQuery(team))],
      ["/api/v1/actors?limit=200&includeDeactivated=true", read(actorsQuery)],
      [`/api/v1/labels?${ofTeam}&limit=200`, read(labelsQuery(team))],
    ],
  };
  controllingWorker()?.postMessage(message);
}

export function subTasksQuery(parent: TaskDetail["identifier"]) {
  return queryOptions({
    queryKey: ["tasks", parent, "sub-tasks"],
    queryFn: keepingNewerShownTasks(async ({ signal }) => {
      const lists = (["false", "true"] as const).map((archived) =>
        api.requestAll(listTasksRoute, {
          query: { parent, archived, limit: 200 },
          signal,
        }),
      );
      return uniqueById((await Promise.all(lists)).flat());
    }),
  });
}

type SpansBlock = { ids: Set<TaskId>; answer: Promise<TaskSpans> };
type TaskSpans = ReadonlyMap<string, readonly TaskSpan[]>;
const openBlocks = new Map<AxisDays, SpansBlock>();

function blockOfSpans(days: AxisDays): SpansBlock {
  const open = openBlocks.get(days);
  if (open && open.ids.size < 50) return open;
  const read = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    if (openBlocks.get(days) === block) openBlocks.delete(days);
    const since = new Date(startOfAxis(days, clock())).toISOString();
    const query = { ids: [...block.ids].join(), since };
    const { data } = await api.request(listTaskSpansRoute, { query });
    return new Map(data.map(({ taskId, spans }) => [taskId, spans]));
  };
  const block: SpansBlock = { ids: new Set(), answer: read() };
  openBlocks.set(days, block);
  return block;
}

export function taskSpansQuery(
  task: ListedTask,
  days: AxisDays,
  byAgent: boolean,
) {
  const { id, holderId, statusId } = task;
  return queryOptions({
    queryKey: ["tasks", "spans", days, id, byAgent && task.version],
    retry: byAgent ? false : shouldRetry,
    queryFn: async ({ client }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { ids, answer } = blockOfSpans(days);
        ids.add(id);
        const spans = (await answer).get(id) ?? [];
        const last = spans.at(-1);
        if (
          !byAgent ||
          (last?.holderId === holderId && last.statusId === statusId)
        )
          return spans;
        if (!attempt)
          await client.refetchQueries(
            { queryKey: ["tasks", "agent-work", holderId], type: "active" },
            { cancelRefetch: false },
          );
      }
      throw new Error("The task and its history do not match.");
    },
  });
}

export class ReloadNeeded extends Error {
  override message = "Reload to use this view.";
}

const clientFor = (understands: (answer: unknown) => boolean, live = false) =>
  createClient({
    onMismatch,
    ...(live && { headers: { [liveOnlyHeader]: "true" } }),
    fetch: async (input, init) => {
      const response = await apiFetch(input, init);
      if (!response.ok) return response;
      const answer = await response.clone().json();
      if (savedAnswerReasonOf(response) !== null || !understands(answer)) {
        onMismatch(response);
        throw new ReloadNeeded();
      }
      return response;
    },
  });

export const workspaceReads = clientFor(() => true, true);
export const workspaceTaskClient = (view?: { id: string; version: number }) =>
  clientFor((answer) => {
    const page = TaskListPage.safeParse(answer);
    return (
      page.success &&
      page.data.view?.id === view?.id &&
      page.data.view?.version === view?.version
    );
  }, true);

export const workspaceTaskReads = workspaceTaskClient();

const readAgain = <T>(read: (context: QueryFunctionContext) => Promise<T>) => ({
  queryFn: async (context: QueryFunctionContext) => {
    if (!navigator.onLine) throw new TypeError("Failed to fetch");
    return read(context);
  },
  refetchInterval: () => (navigator.onLine ? 30_000 : false),
  refetchOnReconnect: "always" as const,
});

export function templatesQuery(team: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", team, "templates"],
    staleTime: 0,
    ...readAgain(
      async ({ signal }) =>
        (await api.request(listTemplatesRoute, { query: { team }, signal }))
          .data,
    ),
  });
}

export function viewsQuery(team?: ProjectKey) {
  return queryOptions({
    queryKey: ["views", "of", team ?? null],
    ...readAgain(({ signal }) =>
      clientFor(isKnownList).requestAll(listViewsRoute, {
        query: { team, limit: 200 },
        signal,
      }),
    ),
  });
}

export function viewQuery(id: string) {
  return queryOptions({
    queryKey: ["views", id],
    ...readAgain(async ({ signal }) => {
      try {
        const client = clientFor(isKnownView);
        return await client.request(getViewRoute, { params: { id }, signal });
      } catch (error) {
        if (isProblem(error, "not-found") || isProblem(error, "validation"))
          return null;
        throw error;
      }
    }),
  });
}

export function viewTasksQuery(view: SavedView, day: string) {
  const { id, version } = view;
  const display = displayOf(view);
  const sort = taskSort(display);
  const handoffLine = showsHandoffLine(display) ? "true" : undefined;
  const byDay = view.filter.some(
    ({ field }) => field === "due" || field === "updated",
  );
  const q = viewTextOf(view);
  const key = ["tasks", "view", id, version, sort, byDay && day, handoffLine];
  return queryOptions({
    ...taskListKey(key),
    ...(sort === "manual" && manualReads),
    ...(handoffLine && { staleTime: 0 }),
    queryFn: keepingNewerShownTasks(async ({ signal, client }) => {
      const tasks = clientFor((answer) => {
        const named = (answer as { view?: Partial<SavedView> } | null)?.view;
        if (named?.id !== id) return false;
        if (named.version !== version)
          void client.invalidateQueries(viewQuery(id));
        return !q || named.version === version;
      }, !!q);
      return uniqueById(
        await tasks.requestAll(listTasksRoute, {
          query: { view: id, sort, limit: 200, rowContext, handoffLine },
          signal,
        }),
      );
    }),
    select: withoutArchived,
    retry: (failures, error) =>
      (failures === 0 && isProblem(error, "validation")) ||
      shouldRetry(failures, error),
  });
}

export function openTasksQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "open-tasks"],
    queryFn: ({ signal }) =>
      api.requestAll(listTasksRoute, {
        query: { project: key, open: "true", limit: 200 },
        signal,
      }),
  });
}

export function viewPreferencesQuery(view: DisplayView) {
  return queryOptions({
    queryKey: [
      "view-preferences",
      view.viewType,
      "project" in view ? view.project : null,
    ],
    queryFn: async ({ signal, client, queryKey }) => {
      const { answers, client: listClient } = clientNotingSavedAnswers();
      const { data } = await listClient.request(listViewPreferencesRoute, {
        query: view,
        signal,
      });
      const shown = client.getQueryData<typeof data>(queryKey) ?? data;
      return answers.saved
        ? withNewerVersions(shown, data, "type", "updatedAt")
        : withNewerVersions(data, shown, "type", "updatedAt");
    },
  });
}

export function taskQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier],
    queryFn: keepingANewerShownTask(({ signal }) =>
      api.request(getTaskRoute, {
        params: { ref: identifier },
        query: { include: "graph,pullRequests" },
        signal,
      }),
    ),
  });
}

export function invalidateOutcomeProgress(
  client: QueryClient,
  session: Session,
  id: OutcomeId | null,
) {
  if (!id || !session?.isCurrent()) return;
  void client.invalidateQueries({ queryKey: outcomeListsKey(session.userId) });
  void client.invalidateQueries({
    queryKey: outcomeQuery(session.userId, id).queryKey,
  });
}

export function showSavedTask(
  queryClient: QueryClient,
  saved: Task,
  session: Session,
  before = saved,
) {
  if (!session?.isCurrent()) return;
  const written = currentSession().writtenTaskVersions;
  written.set(saved.id, Math.max(written.get(saved.id) ?? 0, saved.version));
  for (const id of new Set([saved.outcomeId, before.outcomeId]))
    invalidateOutcomeProgress(queryClient, session, id);
  queryClient.setQueryData(taskQuery(saved.identifier).queryKey, (shown) =>
    !shown || shown.version >= saved.version ? shown : { ...shown, ...saved },
  );
  const cache = queryClient.getQueryCache();
  for (const query of cache.findAll({ queryKey: ["tasks"] })) {
    const { data, dataUpdatedAt: updatedAt, isInvalidated } = query.state;
    if (!Array.isArray(data) || !data.some(({ id }) => id === saved.id))
      continue;
    const row = { ...saved, parentIdentifier: undefined };
    const rows = data.flatMap((shown: ListedTask) => {
      if (shown.id !== saved.id || shown.version >= saved.version)
        return [shown];
      if (
        query.queryKey[1] === "project" &&
        shown.projectId !== saved.projectId
      )
        return [];
      const merged = { ...shown, ...row };
      if (
        shown.assigneeId !== saved.assigneeId ||
        shown.delegateId !== saved.delegateId
      )
        delete merged.lastHandoff;
      return [merged];
    });
    queryClient.setQueryData(query.queryKey, rows, { updatedAt });
    if (isInvalidated) query.invalidate();
  }
}

const ownFields = TaskField.exclude(["title", "description"]);

function valuesBehind(change: UpdateTask, { graph, ...task }: TaskDetail) {
  const values = Object.keys(change).map((name) => {
    if (/^(assigneeId|delegateId|handoffNote)$/.test(name))
      return [task.assigneeId, task.delegateId];
    if (/^(remove)?(blocks|blockedBy)$/i.test(name) && !graph?.truncated)
      return graph?.edges.filter((edge) => edge.kind === "blocks");
    if (name === "labelIds") {
      const labels = new Set<string>(task.labelIds);
      return [...labels.symmetricDifference(new Set(change.labelIds))].sort();
    }
    const field = ownFields.safeParse(name).data;
    return field && task[field];
  });
  if (values.includes(undefined)) return null;
  return JSON.stringify([task.projectId, task.archivedAt, values]);
}

const changeKeys = new Map<string, string>();

export { valuesBehind };

export function readAfterConflict<Seen>(
  refused: unknown,
  read: () => Promise<Seen>,
) {
  if (!isProblem(refused, "precondition-failed")) throw refused;
  return read();
}

export async function saveChange(
  seen: TaskDetail,
  change: UpdateTask,
  changeOf: (latest: TaskDetail) => UpdateTask | null = () => change,
  onAttempt?: (seen: TaskDetail) => string | undefined,
) {
  const params = { ref: seen.identifier };
  const send = async (from: TaskDetail, body: UpdateTask) => {
    const { id, version } = from;
    const ownKey = onAttempt?.(from);
    const slot = `${id}:${version}:${JSON.stringify(body)}`;
    const key = ownKey ?? changeKeys.get(slot) ?? idempotencyKey();
    changeKeys.set(slot, key);
    try {
      const headers = { "idempotency-key": key, "if-match": `"${version}"` };
      const sent = () =>
        api.request(updateTaskRoute, { params, headers, body });
      const queued = onAttempt || "title" in body || "description" in body;
      const answer = await (queued ? sent() : confirmWrite(sent));
      changeKeys.delete(slot);
      return answer;
    } catch (error) {
      if (!unconfirmed(error)) changeKeys.delete(slot);
      throw error;
    }
  };
  try {
    return { ...(await send(seen, change)), before: seen, repeated: false };
  } catch (refused) {
    const before = valuesBehind(change, seen);
    if (!before) throw refused;
    const query = { include: "graph" };
    const latest = await readAfterConflict(refused, () =>
      api.request(getTaskRoute, { params, query }).catch(() => null),
    );
    const again = latest && changeOf(latest);
    if (!again || valuesBehind(again, latest) !== before) throw refused;
    return { ...(await send(latest, again)), before: latest, repeated: true };
  }
}

export const unconfirmed = (error: unknown) =>
  !isProblem(error) ||
  error.status >= 500 ||
  isProblem(error, "idempotency-key-in-use");

async function confirmWrite<Answer>(send: () => Promise<Answer>) {
  const offline = connectivity.current() === "offline";
  try {
    return await send();
  } catch (error) {
    if (offline || !unconfirmed(error)) throw error;
    await api.request(meRoute).catch(() => undefined);
    return send().catch((again) => {
      if (!unconfirmed(again)) throw again;
      throw new Error("The change could not be confirmed.");
    });
  }
}

export async function saveArchived(
  { id, version }: Pick<Task, "id" | "version">,
  archived: boolean,
  key = idempotencyKey(),
) {
  const send = () =>
    api.request(setTaskArchiveStateRoute, {
      params: { ref: id },
      headers: { "idempotency-key": key, "if-match": `"${version}"` },
      body: { archived },
    });
  return confirmWrite(send);
}

export function taskTitleQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier, "title"],
    queryFn: async ({ signal }) =>
      (await api.request(getTaskRoute, { params: { ref: identifier }, signal }))
        .title,
    retry: false,
  });
}

export function activityQuery(
  userId: ActorId,
  filters: Pick<ActivityQuery, "actorId" | "kind" | "joined">,
) {
  return infiniteQueryOptions({
    queryKey: ["activity", userId, filters],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.request(listActivityRoute, {
        query: {
          ...filters,
          joined: filters.joined ? "true" : "false",
          cursor: pageParam ?? undefined,
        },
        signal,
      }),
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
  });
}

export function timelineQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier, "timeline"],
    queryFn: ({ signal }) =>
      api.request(getTaskTimelineRoute, {
        params: { ref: identifier },
        signal,
      }),
  });
}

export function peekQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier, "peek"],
    queryFn: ({ signal }) =>
      api.request(getTaskRoute, {
        params: { ref: identifier },
        query: { include: "comments" },
        signal,
      }),
  });
}

export const isLive = ({ deletedAt }: DiscussionComment) => deletedAt === null;

export function olderCommentQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier, "older-comment"],
    queryFn: async ({ client }) => {
      const fresh = { ...timelineQuery(identifier), staleTime: 0 };
      const { data } = await client.fetchQuery(fresh);
      return (
        data
          .flatMap((item) => (item.kind === "comment" ? [item.comment] : []))
          .findLast(isLive) ?? null
      );
    },
  });
}

export function membersQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "members"],
    queryFn: ({ signal }) =>
      api.requestAll(listProjectMembersRoute, {
        params: { key },
        query: { limit: 200 },
        signal,
      }),
  });
}

export function labelGroupsQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "label-groups"],
    queryFn: ({ signal }) =>
      api.requestAll(listLabelGroupsRoute, {
        query: { project: key, limit: 200 },
        signal,
      }),
  });
}

export function labelsQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "labels"],
    queryFn: ({ signal }) =>
      api.requestAll(listLabelsRoute, {
        query: { project: key, limit: 200 },
        signal,
      }),
  });
}

export function projectChatIntegrationsQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "chat-integrations"],
    queryFn: ({ signal }) =>
      api.requestAll(listProjectChatIntegrationsRoute, {
        params: { key },
        query: { limit: 200 },
        signal,
      }),
  });
}

export const myChatIntegrationsQuery = queryOptions({
  queryKey: ["me", "chat-integrations"],
  queryFn: ({ signal }) =>
    api.requestAll(listMyChatIntegrationsRoute, {
      query: { limit: 200 },
      signal,
    }),
});

export const inboxScope = { id: "notifications" };
type InboxQueue = {
  active: number;
  byTarget: Map<string, Promise<unknown>>;
  bulk: Promise<unknown>;
};
const inboxQueues = new WeakMap<QueryClient, InboxQueue>();

function inboxQueue(client: QueryClient) {
  let queue = inboxQueues.get(client);
  if (!queue) {
    queue = { active: 0, byTarget: new Map(), bulk: Promise.resolve() };
    inboxQueues.set(client, queue);
  }
  return queue;
}

export function enqueueInbox<T>(
  client: QueryClient,
  target: string | undefined,
  run: () => Promise<T>,
) {
  const queue = inboxQueue(client);
  const wait = target
    ? [queue.bulk, queue.byTarget.get(target)]
    : [queue.bulk, ...queue.byTarget.values()];
  const next = Promise.allSettled(wait).then(run);
  const done = next.catch(() => {});
  if (target) queue.byTarget.set(target, done);
  else queue.bulk = done;
  return next;
}

export function trackInboxWrite(client: QueryClient, delta: 1 | -1) {
  const queue = inboxQueue(client);
  queue.active += delta;
  return queue.active === 1 && delta > 0;
}

export function refreshInbox(client: QueryClient, settled = false) {
  if (
    client.isMutating({
      predicate: ({ options }) => options.scope?.id === inboxScope.id,
    }) !== (settled ? 0 : 1) ||
    (inboxQueues.get(client)?.active ?? 0) > 0
  )
    return;
  return client.invalidateQueries({ queryKey: [inboxScope.id] });
}

export type InboxEdit = (items: Notification[]) => Notification[];
export type NoticeEdit = (items: OutcomeNotice[]) => OutcomeNotice[];
type ListEdits<T> = { base?: T[]; pending: Set<(items: T[]) => T[]> };
const listEdits = new WeakMap<QueryClient, Map<string, ListEdits<unknown>>>();
const previewList = <T>({ base, pending }: ListEdits<T>) =>
  base && [...pending].reduce((items, edit) => edit(items), base);
function applyPending<T>(
  client: QueryClient,
  key: readonly unknown[],
  items: T[],
  signal: AbortSignal,
) {
  const edits = listEdits.get(client)?.get(hashKey(key)) as
    | ListEdits<T>
    | undefined;
  if (!edits || signal.aborted) return items;
  edits.base = items;
  return previewList(edits) ?? items;
}
function editList<T>(
  client: QueryClient,
  queryKey: readonly unknown[],
  edit: (items: T[]) => T[],
) {
  const key = hashKey(queryKey);
  void client.cancelQueries({ queryKey });
  const byKey = listEdits.get(client) ?? new Map<string, ListEdits<unknown>>();
  listEdits.set(client, byKey);
  const base = client.getQueryData<T[]>(queryKey);
  const edits = (byKey.get(key) as ListEdits<T> | undefined) ?? {
    ...(base && { base }),
    pending: new Set<(items: T[]) => T[]>(),
  };
  byKey.set(key, edits as ListEdits<unknown>);
  edits.pending.add(edit);
  client.setQueryData(queryKey, previewList(edits));
  return (saved: boolean) => {
    void client.cancelQueries({ queryKey });
    if (saved && edits.base) edits.base = edit(edits.base);
    edits.pending.delete(edit);
    if (!edits.pending.size) byKey.delete(key);
    client.setQueryData(queryKey, previewList(edits));
  };
}
const inboxKey = ["notifications", "inbox"] as const;
const outcomeNoticesKey = ["notifications", "outcome-notices"] as const;
export const editInbox = (client: QueryClient, edit: InboxEdit) =>
  editList(client, inboxKey, edit);
export const editOutcomeNotices = (client: QueryClient, edit: NoticeEdit) =>
  editList(client, outcomeNoticesKey, edit);

export const inboxQuery = queryOptions({
  queryKey: inboxKey,
  queryFn: async ({ client, signal }): Promise<Notification[]> =>
    applyPending(
      client,
      inboxKey,
      await api.requestAll(listNotificationsRoute, {
        query: { includeSnoozed: "true", limit: 200 },
        signal,
      }),
      signal,
    ),
});

export const outcomeNoticesQuery = queryOptions({
  queryKey: outcomeNoticesKey,
  queryFn: async ({ client, signal }): Promise<OutcomeNotice[]> => {
    try {
      const { data } = await api.request(listOutcomeNoticesRoute, { signal });
      return applyPending(client, outcomeNoticesKey, data, signal);
    } catch (error) {
      if (isProblem(error) && error.status === 404) return [];
      throw error;
    }
  },
  retry: false,
  refetchInterval: 30_000,
});

export const holderMentionsQuery = queryOptions({
  queryKey: ["notifications", "holder-mentions"],
  queryFn: ({ signal }) =>
    api.requestAll(listNotificationsRoute, {
      query: { unreadOnly: "true", holderMentionOnly: "true", limit: 200 },
      signal,
    }),
  refetchInterval: 30_000,
  refetchOnReconnect: "always",
});

export const unreadInboxBadgeQuery = queryOptions({
  queryKey: ["notifications", "unread-count"],
  queryFn: async ({ client, signal }) => {
    const badge = unreadBadgeOf(
      await api.request(listNotificationsRoute, {
        query: { unreadOnly: "true", limit: unreadBadgePageSize },
        signal,
      }),
    );
    const held = client.getQueryData(inboxQuery.queryKey);
    if (held !== undefined && unreadCountOf(undefined, held) !== badge) {
      void client.invalidateQueries(inboxQuery, { cancelRefetch: false });
    }
    return badge;
  },
  refetchInterval: 30_000,
});

export const pushSubscriptionsQuery = queryOptions({
  queryKey: ["me", "push-subscriptions"],
  queryFn: ({ signal }) =>
    api.requestAll(listPushSubscriptionsRoute, {
      query: { limit: 200 },
      signal,
    }),
});

export const notificationSettingsQuery = queryOptions({
  queryKey: ["me", "notification-settings"],
  queryFn: ({ signal }) =>
    api.request(getNotificationSettingsRoute, { signal }),
});

export const hasPasswordQuery = queryOptions({
  queryKey: ["me", "has-password"],
  queryFn: async ({ signal }) => {
    const me = await readMe(signal);
    return me.kind === "human" && me.hasPassword;
  },
});

export const sessionEndQuery = queryOptions({
  queryKey: ["me", "session-end"],
  queryFn: async ({ signal }) => (await readMe(signal)).session?.endsAt ?? null,
  refetchInterval: 60 * 60 * 1000,
});

export const totpQuery = queryOptions({
  queryKey: ["me", "totp"],
  queryFn: ({ signal }): Promise<ShownTotpStatus> =>
    api.request(getTotpRoute, { signal }),
  refetchOnWindowFocus: "always",
});

export const linkedIdentitiesQuery = queryOptions({
  queryKey: ["me", "identities"],
  queryFn: ({ signal }) =>
    api.requestAll(listIdentitiesRoute, { query: { limit: 200 }, signal }),
});

export const personalApiKeysQuery = queryOptions({
  queryKey: ["me", "tokens"],
  queryFn: ({ signal }) =>
    api.requestAll(listTokensRoute, { query: { limit: 200 }, signal }),
});

export const oauthGrantsQuery = queryOptions({
  queryKey: ["me", "oauth-grants"],
  refetchOnMount: "always",
  queryFn: async ({ signal }) =>
    (await api.request(listOAuthGrantsRoute, { signal })).data,
});

export function taskSubscribersQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier, "subscribers"],
    queryFn: ({ signal }) =>
      api.requestAll(listTaskSubscribersRoute, {
        params: { ref: identifier },
        query: { limit: 200 },
        signal,
      }),
  });
}

export const everyActorQuery = queryOptions({
  queryKey: ["actors"],
  queryFn: ({ signal }) =>
    api.requestAll(listActorsRoute, {
      query: { limit: 200, includeDeactivated: "true" },
      signal,
    }),
});

export const actorsQuery = queryOptions({
  ...everyActorQuery,
  select: (everyone) => everyone.filter((actor) => !actor.deactivatedAt),
});

export const agentsQuery = queryOptions({
  queryKey: ["agents"],
  queryFn: ({ signal }) =>
    api.requestAll(listAgentsRoute, { query: { limit: 200 }, signal }),
});

export const identityProvidersQuery = queryOptions({
  queryKey: ["admin", "identity-providers"],
  queryFn: ({ signal }) =>
    api.requestAll(listIdentityProvidersRoute, {
      query: { limit: 200 },
      signal,
    }),
});

export const identityProviderPresetsQuery = queryOptions({
  queryKey: ["admin", "identity-provider-presets"],
  queryFn: async ({ signal }) =>
    (await api.request(listIdentityProviderPresetsRoute, { signal })).data,
});

export const githubConnectionQuery = queryOptions({
  queryKey: ["admin", "github-connection"],
  queryFn: ({ signal }) =>
    api
      .request(getGitHubConnectionRoute, { signal })
      .catch((error: unknown) => {
        if (isProblem(error, "not-found")) return null;
        throw error;
      }),
  staleTime: 0,
});

export const webhooksQuery = queryOptions({
  queryKey: ["admin", "webhooks"],
  queryFn: ({ signal }) =>
    api.requestAll(listWebhooksRoute, { query: { limit: 200 }, signal }),
});

export const usersQuery = queryOptions({
  queryKey: ["admin", "users"],
  queryFn: ({ signal }) =>
    api.requestAll(listUsersRoute, { query: { limit: 200 }, signal }),
});

export const invitesQuery = queryOptions({
  queryKey: ["admin", "invites"],
  queryFn: ({ signal }) =>
    api.requestAll(listInvitesRoute, { query: { limit: 200 }, signal }),
});

export const oauthClientPolicyQuery = queryOptions({
  queryKey: ["admin", "oauth-client-policy"],
  queryFn: ({ signal }) => api.request(getOAuthClientPolicyRoute, { signal }),
});

export const adminOAuthClientsQuery = queryOptions({
  queryKey: ["admin", "oauth-clients"],
  queryFn: ({ signal }) =>
    api.requestAll(listAdminOAuthClientsRoute, {
      query: { limit: 200 },
      signal,
    }),
});

export function adminOAuthClientQuery(id: string) {
  return queryOptions({
    queryKey: ["admin", "oauth-clients", id],
    queryFn: async ({ signal }) => {
      try {
        return await api.request(getAdminOAuthClientRoute, {
          params: { id },
          signal,
        });
      } catch (error) {
        if (isProblem(error, "not-found")) return null;
        throw error;
      }
    },
  });
}

export const oauthClientApprovalsQuery = queryOptions({
  queryKey: ["admin", "oauth-client-approvals"],
  queryFn: ({ signal }) =>
    api.requestAll(listOAuthClientApprovalsRoute, {
      query: { limit: 200 },
      signal,
    }),
});

export function oauthClientApprovalQuery(id: string) {
  return queryOptions({
    queryKey: ["admin", "oauth-client-approvals", id],
    queryFn: async ({ signal }) => {
      try {
        return await api.request(getOAuthClientApprovalRoute, {
          params: { id },
          signal,
        });
      } catch (error) {
        if (isProblem(error, "not-found") || isProblem(error, "validation"))
          return null;
        throw error;
      }
    },
  });
}

export function webhookQuery(id: WebhookId) {
  return queryOptions({
    queryKey: ["admin", "webhook", id],
    queryFn: async ({ signal }) => {
      try {
        return await api.request(getWebhookRoute, { params: { id }, signal });
      } catch (error) {
        if (isProblem(error, "not-found")) return null;
        throw error;
      }
    },
  });
}

export function webhookDeliveriesQuery(id: WebhookId) {
  return infiniteQueryOptions({
    queryKey: ["admin", "webhook", id, "deliveries"],
    queryFn: async ({ signal, pageParam }) =>
      (
        await api.request(listDeliveriesRoute, {
          params: { id },
          query: { limit: deliveriesPageSize, beforeSeq: pageParam },
          signal,
        })
      ).data,
    initialPageParam: undefined as EventSeq | undefined,
    getNextPageParam: olderDeliveriesBefore,
  });
}

export const auditEntryTypesQuery = queryOptions({
  queryKey: ["admin", "audit-entry-types"],
  queryFn: async ({ signal }) =>
    (await api.request(listAuditEntryTypesRoute, { signal })).data,
});

export function auditEntriesQuery(
  query: AuditEntriesQuery,
  search: unknown = query,
) {
  return infiniteQueryOptions({
    queryKey: ["admin", "audit-entries", search],
    queryFn: ({ signal, pageParam }) =>
      api.request(listAuditEntriesRoute, {
        query: { ...query, cursor: pageParam },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function connectionEventsQuery({
  id,
  identifier,
}: Pick<Task, "id" | "identifier">) {
  return infiniteQueryOptions({
    queryKey: ["tasks", identifier, "connection-events"],
    queryFn: ({ signal, pageParam }) =>
      api.request(listConnectionEventsRoute, {
        query: { taskId: id, cursor: pageParam },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
  });
}

export function agentQuery(id: ActorId) {
  return queryOptions({
    queryKey: ["agents", id],
    queryFn: async ({ signal }) => {
      try {
        return await api.request(getAgentRoute, { params: { id }, signal });
      } catch (error) {
        if (isProblem(error, "not-found")) return null;
        throw error;
      }
    },
  });
}

export function agentTokensQuery(id: ActorId) {
  return queryOptions({
    queryKey: ["agents", id, "tokens"],
    queryFn: ({ signal }) =>
      api.requestAll(listAgentTokensRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  });
}

export function agentOAuthGrantsQuery(id: ActorId) {
  return queryOptions({
    queryKey: ["agents", id, "oauth-grants"],
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      api.requestAll(listAgentOAuthGrantsRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  });
}

export function agentWebhookQuery(id: ActorId) {
  return queryOptions({
    queryKey: ["agents", id, "webhook"],
    queryFn: async ({ signal, client }) => {
      try {
        return await api.request(getAgentWebhookRoute, {
          params: { id },
          signal,
        });
      } catch (error) {
        if (isProblem(error, "not-found")) return null;
        if (
          isProblem(error, "workspace-owner-required") ||
          (isProblem(error, "forbidden") &&
            client.getQueryData(meQuery.queryKey)?.workspaceRole === "owner")
        ) {
          return "join-required" as const;
        }
        throw error;
      }
    },
  });
}

export function projectByKey(
  projects: readonly Project[],
  key: string,
): Project | undefined {
  return projects.find((project) => project.key === key);
}

export function projectById(
  projects: readonly Project[],
  id: ProjectId,
): Project | undefined {
  return projects.find((project) => project.id === id);
}

export async function findProject(
  queryClient: QueryClient,
  key: string,
): Promise<Project | undefined> {
  const listed = projectByKey(
    await queryClient.ensureQueryData(projectsQuery),
    key,
  );
  if (listed !== undefined) return listed;
  const earlierKey = ProjectKey.safeParse(key);
  if (!earlierKey.success) return undefined;
  try {
    return await api.request(getProjectRoute, {
      params: { key: earlierKey.data },
    });
  } catch (error) {
    if (isProblem(error, "not-found")) return undefined;
    throw error;
  }
}

export function managesProject(project: Project, me: User): boolean {
  return (
    project.myRole === "admin" ||
    (project.myRole !== null && me.role === "admin")
  );
}

export function signInLinkQuery(token: string) {
  return queryOptions({
    queryKey: ["sign-in-links", token],
    queryFn: ({ signal }) =>
      api.request(previewSignInLinkRoute, { body: { token }, signal }),
  });
}

export function inviteQuery(token: string) {
  return queryOptions({
    queryKey: ["invite-tokens", token],
    queryFn: ({ signal }) =>
      api.request(previewInviteRoute, { body: { token }, signal }),
  });
}

export function oauthConsentQuery(request: string) {
  return queryOptions({
    queryKey: ["oauth-consent", request],
    queryFn: ({ signal }) =>
      api.request(getOAuthConsentRoute, { query: { request }, signal }),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export async function signedInUser(
  queryClient: QueryClient,
): Promise<User | null> {
  try {
    return await queryClient.ensureQueryData(meQuery);
  } catch (error) {
    if (isProblem(error, "unauthenticated")) return null;
    throw error;
  }
}

export function shouldRetry(failureCount: number, error: unknown): boolean {
  const clientError =
    error instanceof ReloadNeeded ||
    (error instanceof ProblemError && error.status < 500);
  const offline = connectivity.current() === "offline";
  return !clientError && !offline && failureCount < 2;
}

export function captureSession(client: QueryClient) {
  const userId = client.getQueryData(meQuery.queryKey)?.id;
  if (!userId) return;
  const me = { queryKey: meQuery.queryKey, exact: true };
  const query = client.getQueryCache().find(me);
  return {
    userId,
    isCurrent: () =>
      client.getQueryData(meQuery.queryKey)?.id === userId &&
      client.getQueryCache().find(me) === query,
  };
}

export type Session = ReturnType<typeof captureSession>;

const localTimeZone = () => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz === "UTC" ? undefined : tz;
};

export function outcomesQuery(
  userId: ActorId,
  team?: ProjectKey,
  state?: OutcomeState,
  archived = false,
) {
  return queryOptions({
    queryKey: [...outcomeListsKey(userId), { team, state, archived }] as const,
    staleTime: 0,
    queryFn: ({ client, queryKey, signal }) =>
      readOutcomes(
        client,
        captureSession(client),
        userId,
        queryKey,
        signal,
        () =>
          api.requestAll(listOutcomesRoute, {
            query: {
              limit: 200,
              ...(team ? { team } : {}),
              ...(state ? { state: [state] } : {}),
              archived: archived ? "true" : "false",
              ...(localTimeZone() ? { timeZone: localTimeZone() } : {}),
            },
            signal,
          }),
      ),
  });
}

export async function discardRefusedOutcome(
  client: QueryClient,
  session: Session,
  teamKey: ProjectKey | undefined,
  outcomeId: OutcomeId | null | undefined,
  error: unknown,
) {
  if (
    !teamKey ||
    !outcomeId ||
    !session?.isCurrent() ||
    !isProblem(error) ||
    error.status !== 422 ||
    (error.slug !== "team-not-in-outcome" && error.slug !== "outcome-archived")
  )
    return false;
  const { queryKey } = outcomesQuery(session.userId, teamKey);
  await client.cancelQueries({ queryKey, exact: true });
  if (!session.isCurrent()) return false;
  client.setQueryData(queryKey, (items) =>
    items?.filter(({ id }) => id !== outcomeId),
  );
  void client.invalidateQueries({ queryKey, exact: true });
  return true;
}

export function outcomeQuery(userId: ActorId, id: OutcomeId) {
  return queryOptions({
    queryKey: outcomeDetailKey(userId, id),
    staleTime: 0,
    queryFn: ({ client, signal }) =>
      readOutcome(client, captureSession(client), userId, id, signal, () =>
        api.request(getOutcomeRoute, {
          params: { id },
          query: localTimeZone() ? { timeZone: localTimeZone() } : {},
          signal,
        }),
      ),
    retry: false,
  });
}

export function outcomeTasksQuery(
  userId: ActorId,
  id: OutcomeId,
  teams: readonly ProjectId[],
  sort: TaskSort = "priority",
  archived = false,
  q?: string,
) {
  return queryOptions({
    queryKey: [
      ...outcomeTasksKey(userId, id),
      teams.toSorted(),
      sort,
      archived,
      ...(q ? [q] : []),
    ] as const,
    staleTime: 0,
    queryFn: keepingNewerShownTasks(({ signal }) =>
      api.requestAll(listTasksRoute, {
        query: {
          outcome: id,
          rowContext,
          limit: 200,
          sort,
          archived: archived ? "true" : "false",
          ...(q ? { q } : {}),
        },
        signal,
      }),
    ),
  });
}
