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

A deprecated item keeps working until a later release removes it. Any later release may do so, and its notes list the removal under **API**. Nothing else is removed. Responses carry no deprecation header, so read the release notes or compare `openapi.json` between the two versions before you upgrade.

## Upgrading

The MCP server, the SDK, and the CLI are released with the server and carry its version. Update them together with the server, along with any tool definitions you copied from them.

## For contributors

CI compares `openapi.json` and `tools.json` with the previous release tag. It fails on a breaking change that the two files show, unless the change removes an item that the tag marks deprecated. For MCP tools it catches a removed tool, a removed parameter, and a parameter that is new and required or became required. It cannot see a problem type that no schema lists, or a narrowed type in a tool parameter, so check those in review. Run the same check before you push:

```sh
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/mcp tools   # regenerate packages/mcp/tools.json
pnpm api:check
```

`pnpm api:check` needs the full history and the release tags (`git fetch --unshallow --tags` in a shallow clone). It uses [oasdiff](https://github.com/oasdiff/oasdiff) 1.46.0 from `PATH`. Without one it downloads that release into `$XDG_CACHE_HOME/resolay`, or `~/.cache/resolay`, and verifies its checksum on every run. It runs on Linux and macOS and needs `curl` and `tar`.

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

A breaking change that already reached `main` without a deprecation is recorded in `packages/schema/api-breaking-acknowledged.json` with the release tag it was found against. An entry applies only while that tag is the previous release, and the next release's notes list every entry under **API**.
