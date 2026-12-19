# API stability

Resolay has one API version, `/api/v1`. It changes by addition. An item is removed only after a release has marked it deprecated. There is no `/api/v2` beside it and no fixed period between a deprecation and the removal.

## What is stable

From the release that first contains them:

- Every operation, parameter, request field, response field, and request enum value in [`packages/schema/openapi.json`](../packages/schema/openapi.json), which a running server answers at `GET /api/v1/openapi.json`. This includes `/oauth/token` and `/oauth/revoke`.
- Problem types, event types, and webhook headers.
- The MCP tool names and their input schemas, listed in [`packages/mcp/tools.json`](../packages/mcp/tools.json).

## What counts as breaking

- Removing or renaming an operation, a parameter, a request or response field, an MCP tool, or an MCP tool parameter.
- Making an optional request field or parameter required, or adding a required one.
- Making a required response field optional or nullable.
- Narrowing the type or the values a request accepts.
- Changing the type of a response field, or removing a value from a response enum.
- Changing the status code or problem type of an existing case.

These are not breaking, so write clients to ignore what they do not know:

- A new operation, optional parameter, optional request field, or response field.
- A new value in a response enum, a new event type, or a new problem type.
- A new MCP tool or optional tool parameter.

## Deprecation and removal

A deprecated operation, parameter, or field carries `deprecated: true` in the OpenAPI document, and its description starts with the reason, such as "Deprecated: use `delegateId` instead." A deprecated MCP tool starts its description the same way. The release notes list each deprecation under **API**.

A deprecated item keeps working until a later minor release removes it, and that release's notes list the removal under **API**. A patch release removes nothing. Nothing else is removed. Responses carry no deprecation header, so read the release notes or compare `openapi.json` between the two versions before you upgrade.

## Upgrading

The MCP server, the SDK, and the CLI are released with the server and carry its version. Update them together with the server, along with any tool definitions you copied from them.

## For contributors

CI compares `openapi.json` and `tools.json` with the previous release tag. It fails on a breaking change that the two files show, unless the change removes an item that the tag marks deprecated. For MCP tools, and for every request parameter and request body, it compares each input schema in depth: a removed tool or property, a property that is new and required or became required, a narrowed type, a removed enum value or union alternative, and a tightened limit or pattern all fail.

The check has limits, so check these in review:

- It sees only the two files. A problem type that no schema lists, an event payload, a webhook header, and behavior behind an unchanged schema are outside it.
- It cannot tell whether a changed `pattern` accepts more or less, so every changed pattern in a request or a tool input fails. Acknowledge a change that only widens the pattern, as described below.
- A deprecated field that moves to another schema is treated as a new field there.

Run the same check before you push:

```sh
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/mcp tools   # regenerate packages/mcp/tools.json
pnpm api:check
```

`pnpm api:check` needs the full history and the release tags (`git fetch --unshallow --tags` in a shallow clone). On your machine it uses [oasdiff](https://github.com/oasdiff/oasdiff) 1.46.0 from `PATH`. Without one, and always in CI, it downloads that release into `$XDG_CACHE_HOME/resolay`, or `~/.cache/resolay`, and verifies its checksum on every run. It runs on Linux and macOS and needs `curl` and `tar`.

To deprecate an item, use the helpers in [`packages/schema/src/deprecation.ts`](../packages/schema/src/deprecation.ts):

```ts
import {
  deprecated,
  deprecatedOperation,
  deprecationReason,
} from "@resolay/schema";

const Task = z.object({
  delegateId: ActorId,
  holderId: deprecated(ActorId, "delegateId"),
});

const listHoldersRoute = createRoute({
  ...deprecatedOperation("listActors"),
});

server.registerTool("list_holders", {
  description: deprecationReason("list_users"),
});
```

`deprecated` marks a schema property, a parameter, or an MCP tool parameter. Release the deprecation first. Remove the item in a later release.

A finding that must stand, such as a breaking change that already reached `main` or a pattern that only became wider, is recorded in `packages/schema/api-breaking-acknowledged.json`. An entry copies the finding's `file`, `id`, `at`, and `text` from the check's output, names the previous release in `baseTag`, and gives a `reason`. The `text` of a schema finding ends with a digest of the affected schema or operation before and after the change, so the entry stops matching when that schema or operation changes again, and the check fails until the entry is updated. The check prints a warning for every entry it applies, and reviewers approve each new entry in the pull request that adds it. An entry applies only while its tag is the previous release. After the next release the check fails until the entry is deleted, and that release's notes list every entry under **API**. An entry that matches no finding also fails.
