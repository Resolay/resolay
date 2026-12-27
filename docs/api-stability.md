# API stability check

[Stability and deprecation](api.md#stability-and-deprecation) is the policy for changes to the API and the MCP tools. This page describes the check that CI runs for it, for people who change the API.

Responses can gain optional fields, enum values, and tagged union variants. Ignore unfamiliar fields and keep reading a list when an item uses a value you do not recognize. Never grant access based on an unfamiliar role or scope.

## What the check compares

The check compares two generated files against the previous release:

- [`packages/schema/openapi.json`](https://github.com/Resolay/resolay/blob/main/packages/schema/openapi.json), which a running server answers at `GET /api/v1/openapi.json`. Besides `/api/v1`, it describes `/oauth/token`, `/oauth/revoke`, `/oauth/register`, `GET` and `POST /oauth/authorize`, `/mcp`, `/mcp/readonly`, and the OAuth metadata documents under `/.well-known/`, so the check covers them too.
- [`packages/mcp/tools.json`](https://github.com/Resolay/resolay/blob/main/packages/mcp/tools.json), the MCP tool names and input schemas.

The check reads the baseline files from the previous release tag.

It fails on a breaking change that the two files show, unless the change removes an item that the previous release marks as deprecated. For every request parameter, request body, and MCP tool input it compares the schemas in depth. These all fail:

- A removed tool or property.
- A property that is new and required, or that became required.
- A narrowed type.
- A removed enum value or union alternative.
- A tightened limit or a new or changed pattern.
- A new optional property that accepts less than the released `additionalProperties` schema, unless that schema accepts everything.

The check compares event payloads defined in the OpenAPI document. An existing response union can gain a tagged object variant if its discriminator value is distinct and it keeps the guarantees shared by the released variants. This includes every field they all require and, recursively, the guarantees common to those fields. A new event type can have its own payload fields while keeping the shared event envelope. Changes to existing variants still go through the OpenAPI comparison.

A request or tool input `oneOf` can gain an alternative if no input matches both it and another alternative. The check accepts alternatives with no type or listed value in common. It also accepts two objects that both require a property and allow no common value for it, such as `viewType` with a different constant in each.

A removal ships in a minor release. A patch release removes nothing.

## Run the check

```sh
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/mcp tools   # regenerate packages/mcp/tools.json
pnpm api:check
```

Run `git fetch --tags` in a full clone before running `pnpm api:check` locally. In a shallow clone, get the full history and tags with `git fetch --unshallow --tags`. The check runs on Linux and macOS and needs `curl` and `tar`.

The check uses oasdiff 1.46.0. Outside CI it uses that version from `PATH` if available. Otherwise it verifies and reuses the release archive in `$XDG_CACHE_HOME/resolay` or `~/.cache/resolay`. A cache miss or checksum mismatch triggers a download, which the check verifies before caching and extracting. [oasdiff](https://github.com/oasdiff/oasdiff)

## What the check cannot see

Check these in review:

- **Anything outside the two files.** Examples include an unlisted problem type, an undocumented webhook header, and event behavior outside the payload schema.
- **Some keywords of a response header schema.** The check compares its type, format and limits, but not `pattern`, `enum`, `anyOf` or `oneOf`. A string header that loses its type also passes.
- **The direction of a pattern change.** Replacing a request or tool input pattern fails even if it accepts more values. Removing a tool input pattern passes. Acknowledge a replacement that only widens the pattern. [Acknowledge a finding](#acknowledge-a-finding)
- **A deprecated field that moves.** A deprecated field that moves to another schema counts as a new field there.

## Deprecate an item

Use the helpers in [`packages/schema/src/deprecation.ts`](https://github.com/Resolay/resolay/blob/main/packages/schema/src/deprecation.ts):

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

`deprecated` marks a schema property, a parameter, or an MCP tool parameter. Release the deprecation first, and remove the item in a later release.

## Acknowledge a finding

A finding that must stand is recorded in `packages/schema/api-breaking-acknowledged.json`. Two examples are a breaking change that already reached `main` and a pattern that only became wider. The file is a JSON list, and each entry has these fields:

| Field     | Value                                          |
| --------- | ---------------------------------------------- |
| `baseTag` | The previous release tag, such as `v0.4.0`.    |
| `file`    | Copied from the finding in the check's output. |
| `id`      | Copied from the finding.                       |
| `at`      | Copied from the finding.                       |
| `text`    | Copied from the finding.                       |
| `reason`  | Why the finding stands.                        |

- **Review.** The check prints a warning for every entry it applies. Reviewers approve each new entry in the pull request that adds it.
- **One change per entry.** A finding's `text` includes a digest of the values used in the comparison. For an oasdiff finding it covers the operation before and after. For an input constraint such as `maximum` it covers the changed keyword's old and new values. An edit to a different keyword can leave that entry valid.
- **Expiry.** An entry applies only while its tag is the previous release. After the next release the check fails until the entry is deleted, and that release's notes list every entry under **API**.
- **No stale entries.** An entry that matches no finding fails the check.
