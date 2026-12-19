# Audit log

Resolay records sign-ins, sign-outs, account and sign-in setting changes, and the [admin commands](server-commands.md#admin-commands) as audit entries. Each entry has its time, type, outcome, the actor when one acted, the IP address, and the user agent.

## Web app

Workspace admins can read the same entries in the web app under **Settings > Audit log**. See [Web app](../guide/web-app.md) for the page's columns and filters.

## Who can read it

A workspace admin, with a session or a token that has the `admin` scope. Members, agents, and tokens without the scope get `403`.

## Read the entries

`GET /api/v1/audit-entries` lists the entries newest first, 50 to a page and at most 200 with `limit`. Pass the answer's `nextCursor` as `cursor` for the next page.

| Parameter       | Keeps                                                                             |
| --------------- | --------------------------------------------------------------------------------- |
| `type`          | The entries of these types, as a comma-separated list such as `login,ssoLogin`.   |
| `actorId`       | The entries that this actor made.                                                 |
| `ip`            | The entries from this IPv4 or IPv6 address.                                       |
| `createdAfter`  | The entries created after this time, given with `Z` or a UTC offset.              |
| `createdBefore` | The entries created before this time.                                             |
| `hideSignIns`   | With `true`, everything except the `login` and `ssoLogin` entries that succeeded. |

An entry's `metadata` holds what the type recorded and its `outcome`: `success`, `failure`, or `denied`. `actor` is `null` for an admin command, a failure, and a refusal.

`GET /api/v1/audit-entry-types` lists every type with what it records.

## Retention

Entries are kept for 90 days and then deleted.
