# Audit log

Resolay records workspace setup, sign-ins, sign-outs, account and sign-in setting changes, and the [admin commands](server-commands.md#admin-commands) as audit entries. Each entry has its time, type, outcome, the actor when one acted, the IP address, and the user agent.

## Web app

Workspace owners can read the same entries in the web app under **Settings > Administration > Audit log**. See [Web app](../guide/web-app.md) for the page's columns and filters.

## Who can read it

A workspace owner, with a session or a token that has the `admin` scope. Workspace admins who are not owners, members, agents, and tokens without the scope get `403`.

## Read the entries

`GET /api/v1/audit-entries` lists the entries newest first, 50 to a page and at most 200 with `limit`. Pass the answer's `nextCursor` as `cursor` for the next page.

| Parameter       | Keeps                                                                                 |
| --------------- | ------------------------------------------------------------------------------------- |
| `type`          | The entries of these types, as a comma-separated list such as `login,ssoLogin`.       |
| `actorId`       | The entries that this actor made.                                                     |
| `ip`            | The entries from this IPv4 or IPv6 address.                                           |
| `createdAfter`  | The entries created after this time, with `Z` or an offset from `-12:00` to `+14:00`. |
| `createdBefore` | The entries created before this time.                                                 |
| `hideSignIns`   | With `true`, everything except the `login` and `ssoLogin` entries that succeeded.     |

An entry's `metadata` holds what the type recorded and its `outcome`: `success`, `failure`, or `denied`. `actor` is `null` for a server CLI command, a failure, and a refusal.

`GET /api/v1/audit-entry-types` lists every type with what it records.

The audit log records team deletion as `teamDelete`, restoration as `teamRestore`, and permanent removal as `teamPurge`.

Filter by `type=setup` to see completed setup, wrong setup tokens (`failure`), and attempts refused by the client address limit (`denied`). Setup entries omit the submitted token.

## Two-factor authentication

| Type                      | Records                                                                  |
| ------------------------- | ------------------------------------------------------------------------ |
| `totpEnable`              | A person turned on two-factor authentication.                            |
| `totpDisable`             | A person turned off two-factor authentication.                           |
| `totpReset`               | An admin or the server CLI removed a person's two-factor authentication. |
| `recoveryCodesRegenerate` | A person replaced their recovery codes.                                  |

A successful `login` that used two-factor authentication includes `metadata.secondFactor`. Its value is `totp` for an authenticator code or `recoveryCode` for a recovery code. The same field records which code a person used to turn off two-factor authentication.

## OAuth sign-in for MCP clients

| Type             | Records                                                                                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oauthAuthorize` | A person approved an MCP client on the consent page, as themselves or as an agent.                                                                                                                                                  |
| `oauthRevoke`    | An MCP client's access ended because the client revoked one of its tokens, or the person who approved it chose **Revoke access** under **Authorized applications**. For a connection that acts as an agent, also the endings below. |

Both record `metadata.clientId`, the client's registered ID or the URL of its metadata document, and `metadata.scopes`, `["read"]` or `["read", "write"]`. For a connection that acts as the person, that person is the entry's actor and its user.

For a connection that acts as an agent, the entry's user is the agent, and its actor is the person who did it: the approver for `oauthAuthorize`, and whoever ended the connection for `oauthRevoke`. The actor is empty when the client or the server CLI ended it. The metadata adds `grantId`, `approvedBy`, the ID of the person who approved it, `agentId`, and `agentHandle`.

The server also writes `oauthRevoke` when it ends a grant because the client presented a used refresh token outside its 30-minute repeat, a sign that someone else may hold a copy. That entry adds `metadata.reason`, `refresh-reuse`.

A connection that acts as an agent writes `oauthRevoke` in every one of these cases too:

| `metadata.reason`      | The connection ended because                                         |
| ---------------------- | -------------------------------------------------------------------- |
| none                   | An admin chose **Revoke** on the agent's page.                       |
| `agent-deactivated`    | The agent was deactivated.                                           |
| `approver-deactivated` | The person who approved it was deactivated.                          |
| `approver-lost-admin`  | The person who approved it stopped being a workspace owner or admin. |
| `password-reset`       | `resolay-server admin reset-password` reset the approver's password. |

### OAuth client administration

| Type                         | Records                                                                                                                    | Metadata                                                                                                                                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oauthClientPolicyChange`    | A workspace owner turned Only OAuth clients allowed by an admin on or off.                                                 | `registeredClientsOnly` with `from` and `to`, and on turning the mode off, `dynamicRegistrationResumes`.                                                                                                                              |
| `oauthClientDocumentApprove` | A workspace owner approved an OAuth client's metadata document, or approved it again, for MCP sign-in.                     | `approvalId`, `clientId`, `name`, `redirectUris`, `previousRedirectUris` (null on first approval), `wasDisabled`, `grantsEnded`, `people`, and `grantsNarrowed` with `peopleNarrowed` when enabling it again narrowed grants to read. |
| `oauthClientDocumentDisable` | A workspace owner disabled the approval of an OAuth client's metadata document, which ended every connection made with it. | `approvalId`, `clientId`, `name`, `grantsEnded`, `people`.                                                                                                                                                                            |
| `oauthClientAccessChange`    | A workspace owner changed the maximum access of an OAuth client or of an approved metadata document.                       | `clientId`, `name`, `approvalId` (null for a registered client), `maximumAccess` with `from` and `to`, `grantsNarrowed`, `people`.                                                                                                    |
| `oauthClientRegister`        | A workspace owner registered an OAuth client for MCP sign-in.                                                              | `clientId`, `name`, `redirectUris`, `tokenEndpointAuthMethod`, `maximumAccess`.                                                                                                                                                       |
| `oauthClientDisable`         | A workspace owner disabled an OAuth client, which ended every connection made with it.                                     | `clientId`, `name`, `grantsEnded`, `people`.                                                                                                                                                                                          |
| `oauthClientEnable`          | A workspace owner enabled an OAuth client again.                                                                           | `clientId`, `name`.                                                                                                                                                                                                                   |
| `oauthClientSecretRotate`    | A workspace owner replaced an OAuth client's secret.                                                                       | `clientId`, `name`.                                                                                                                                                                                                                   |

The workspace owner is the actor in each entry. A maximum access change counts the grants it narrowed and their distinct people. The narrowed counts are live grants and their distinct people. Raising the maximum records zero for both counts.

## GitHub connection

| Type                 | Records                                                                                                          | Metadata                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `githubConnect`      | A workspace owner connected the server to a GitHub App.                                                          | `appId`, `slug`, `account`.                                           |
| `githubDisconnect`   | A workspace owner disconnected the server from its GitHub App, which deleted its key, secrets, and repositories. | `appId`, `slug`, `account`.                                           |
| `githubSecretChange` | A workspace owner replaced the GitHub App's private key or webhook secret.                                       | `appId`, and `secret` with the value `privateKey` or `webhookSecret`. |

The owner is the actor in each entry. No entry holds a key or a secret.

A page of audit entries that holds one of these entries fails with `500` on a replica older than 0.7.0. [Upgrade](upgrade.md) says when to stop such replicas.

## Changes made through an app connection

When someone approves an MCP client in the browser, every event written through that connection stores a copy of the connection's ID, the person who approved it, the agent it acts as if any, the app's client ID, and the app's name. The copy stays readable after the connection ends or the app is deleted, for as long as an audit entry. See [Retention](#retention). **Event retention** doesn't apply to the copy, so the list can include an event that the event API no longer returns.

`GET /api/v1/connection-events` lists these events newest first, for a workspace admin with a session or a token that has the `admin` scope. It takes the same `limit` and `cursor` as the audit log. `taskId` keeps the events of one task. Workspace owners and admins see only events about tasks they can read. In each item, `connection` has `grantId`, `approvedBy`, `agentId`, which is the agent the connection acts as or `null` when it acts as the person, `clientId`, `clientName`, and `active`, which is `false` once the connection has ended. Workspace admins see the same list on the task page under **App connections**.

`clientName` is the name that Resolay had on file when the change was made. Unless an admin registered the app, the app chose that name itself, so check `clientId` to tell apart two apps with the same name.

The list leaves out changes made in the web app, with a personal API key or an agent's client credentials, by the server CLI, or by the server itself, and changes made before the server recorded connections. Adding a task to a Project or removing it from one is listed, but editing the Project itself, and creating or changing an initiative or milestone, and creating or settling a commitment, write no event, so they aren't.

Events that members, webhooks, chat channels, notifications, and MCP clients receive don't include the connection.

## Retention

**Audit log retention** under **Settings > Administration > Workspace**, or `auditRetentionDays` in `PATCH /api/v1/workspace`, sets how many days audit entries and changes made through an app connection are kept, from 1 to 3650. The default is 90, and a day counts as 24 hours. Only a workspace owner can change it.

The API never lists entries or changes older than that, so a shorter time hides them at once. The next hourly cleanup of a server running the `all` or `worker` role deletes them, which cannot be undone. If every server runs the `api` role, expired entries remain in the database.

Each change of the setting records an `auditRetentionChange` entry. Its `metadata` has the days before and after as `from` and `to`, and the workspace owner is the actor.
