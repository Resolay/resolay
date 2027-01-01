# SDK

`@resolay/sdk` is a typed client for the REST API. `createClient` takes the server's URL and either a person's personal access `token` or an agent's `clientId` and `clientSecret`. `request` takes a route from `@resolay/schema` with its `params`, `query`, and `body`, and returns the parsed response.

```ts
import { getTaskRoute, updateTaskRoute } from "@resolay/schema";
import { clientOptionsFromEnv, createClient, isProblem } from "@resolay/sdk";

const resolay = createClient(clientOptionsFromEnv(process.env));
const task = await resolay.request(getTaskRoute, {
  params: { ref: "ENG-42" },
  query: { include: "relay,comments" },
});
try {
  await resolay.request(updateTaskRoute, {
    params: { ref: "ENG-42" },
    body: { delegateId: null, handoffNote: "Done. PR #7 is ready for review." },
  });
} catch (error) {
  if (!isProblem(error, "handoff-without-change")) throw error;
}
```

- **Client credentials.** With a client ID and secret, the client gets an `rso_…` token from `POST /oauth/token` on the first request and reuses it. It gets a new one when fewer than 60 seconds of `expires_in` remain, and once when the API answers `401`, then sends the request again once. It asks for `read`, `tasks:write`, and `comments:write` unless `scopes` names others. A refused token request throws an `OAuthTokenError` with the OAuth `error`.
- **Extra headers.** `headers` adds headers to every request the client sends, `POST /oauth/token` included, for a server behind an access proxy. The client's own `authorization`, `content-type`, and `idempotency-key` replace an extra header of the same name, and so do a call's `headers`.
- **Environment.** `clientOptionsFromEnv(process.env)` reads `RESOLAY_URL` with `RESOLAY_TOKEN`, or with `RESOLAY_CLIENT_ID` and `RESOLAY_CLIENT_SECRET`, and throws an `EnvironmentError` when one is missing or both kinds are set. It reads `RESOLAY_HEADERS` into `headers`, in the format of OpenTelemetry's `OTEL_EXPORTER_OTLP_HEADERS`: `name=value` pairs separated by commas, with percent-encoded values decoded. A malformed entry throws an `EnvironmentError` that names the entry and never shows a value.
- **Errors.** An answer outside `2xx` throws a `ProblemError` that carries the problem document. `isProblem(error, slug)` tests for one problem type. `retryAfterSeconds` is the wait that the answer names in `Retry-After`, or `null`.
- **Pages.** `requestAll` follows `nextCursor` and, like `request`, rejects the list by default if any item fails validation. Pass `onUnreadable(index, item)` to skip items with unfamiliar enum values or tags and receive each original item with its zero-based index, counted across pages for `requestAll`.
- **Idempotency-Key.** Every `POST`, and every write whose route takes an optional `Idempotency-Key` header, sends a new random key. To retry with the same key, pass it in `headers: { "idempotency-key": key }`. Where the route requires the header, the types require it from you and the client makes up none. `onReplayed()` is called when the server answers from an earlier request with the same key.
- **Webhooks.** `verifyWebhook(rawBody, headers, secret)` checks the Standard Webhooks signature and timestamp of a delivery and returns the `Event`. TypeScript narrows `event.data` by `event.type`. It throws when the signature does not match, the timestamp is more than 5 minutes off, or the body is not an event.

```ts
import { verifyWebhook } from "@resolay/sdk";

const event = verifyWebhook(
  rawBody,
  request.headers,
  process.env.RESOLAY_WEBHOOK_SECRET,
);
if (
  event.type === "task.delegated" &&
  event.data.delegate.current?.id === agentId
) {
  await resolay.request(createCommentRoute, {
    params: { ref: event.data.object.identifier },
    body: { type: "agent_progress", body: "On it." },
  });
}
```

- **Events of a later server.** `verifyWebhook` and `request(listEventsRoute)` throw on an event type that the installed SDK does not know. `readWebhook(rawBody, headers, secret)` and `readEvents(client, query)` return such an event with `known: false`, its original `type`, and its `data` as `unknown`. Pass `lastSeq` as the next `after`. Ignore the types you do not know.

```ts
import { readEvents, readWebhook } from "@resolay/sdk";

const received = readWebhook(rawBody, request.headers, secret);
if (received.known) await handle(received.event);
const { data, lastSeq } = await readEvents(resolay, { after });
for (const { known, event } of data) if (known) await handle(event);
```

## Teams

Use the Team route exports from `@resolay/schema` with the same `request` and `requestAll` methods. `Team`, `TeamId`, and `TeamKey` are aliases of `Project`, `ProjectId`, and `ProjectKey`. The existing route exports continue to work.

```ts
import { createTaskRoute, getTeamRoute, listTeamsRoute } from "@resolay/schema";

const teams = await resolay.requestAll(listTeamsRoute);
const team = await resolay.request(getTeamRoute, { params: { key: "ENG" } });
await resolay.request(createTaskRoute, {
  body: { projectId: team.id, title: "Prepare the release notes" },
});
```

The existing SDK route definitions use `projectId`, `project`, and `projectIds` for Team inputs. See the [Teams API](api.md#teams) for the aliases available over REST.
