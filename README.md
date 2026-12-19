# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects, and every task gets a short key such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres.

**Status:** early development. The server runs, migrates its database, and handles setup, local accounts, invites, sessions, personal access tokens, agents that get tokens with OAuth 2.0 client credentials, single sign-on through OpenID Connect, the event log, signed webhooks, projects with members, statuses, and labels, and tasks with hand-offs, sub-tasks, dependencies, comments, and a timeline. The web app covers setup, sign-in, invites, your inbox, project task lists and boards, task pages with hand-offs and comments, project settings, and agent management. Agents work through the API, the SDK, and the MCP server.

**License:** [Apache-2.0](LICENSE) for the server, web app, SDK, CLI, and MCP server.

## Run with Docker Compose

```sh
cd docker
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export RESOLAY_SECRET_KEY=$(openssl rand -base64 32)
docker compose up --detach
curl http://localhost:3000/readyz
```

`docker/compose.yaml` runs the `latest` image. Pin a release such as `0.1.0` or `0.1` instead. [RELEASING.md](RELEASING.md) lists the image tags and how versions change. The first line of the server's log names its version, and `resolay-server version` prints it.

The server applies pending database migrations on start, under a Postgres advisory lock, so several replicas can start at once. Set `RESOLAY_MIGRATE=off` to skip this and migrate separately.

Before it migrates or reads anything, the server waits for the database. It retries a connection that is refused, times out, cannot resolve or reach the host, or meets a Postgres that is starting up or out of connection slots. By default it makes 10 attempts 2 seconds apart, 18 seconds of waiting in all, and logs each failure with the host, port, and database name. It stops at once on a wrong password, a missing database, or a TLS error. When the attempts run out, the server exits with a non-zero status.

| Endpoint                   | Answers                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`             | `200` while the process is up.                                                                                                |
| `GET /readyz`              | `200` when the database answers and every migration is applied, otherwise `503` with a problem document that names the cause. |
| `GET /api/v1/openapi.json` | The OpenAPI 3.1 contract.                                                                                                     |

### First run

Until the workspace exists, the server prints a setup line on start:

```
Setup: http://localhost:3000/setup#token=…
```

Open that URL to create the workspace and its first admin in the web app, or pass the token to `POST /api/v1/setup`. A restart before setup prints a new token. For automated installs, set `RESOLAY_SETUP_TOKEN` instead. Without HTTP, create the admin from a shell in the container:

```sh
docker compose exec resolay resolay-server admin create --email you@example.com --handle you
```

The first admin is the break-glass account. It never signs in through single sign-on, and the API cannot demote or deactivate it. It signs in with its password while password sign-in is on, and otherwise through a one-time [break-glass](#break-glass) link. Everyone else joins through invites (`POST /api/v1/invites`), which an admin shares as a link valid for 7 days.

Setup also creates a first project named after the workspace, with the break-glass admin as its project admin. Its key is the first three letters and digits of the workspace name, such as `ACM` for Acme. When those do not form a valid key, the key is `TASK`.

### Break-glass commands

Run these with `docker compose exec resolay` in front. Each one writes an audit record.

| Command                                            | Effect                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `resolay-server admin create --email E --handle H` | Creates an admin. Before setup, creates the workspace and its break-glass admin.         |
| `resolay-server admin reset-password --email E`    | Sets a new password, ends the user's sessions, and revokes their personal access tokens. |
| `resolay-server admin break-glass --email E`       | Prints a one-time sign-in link for the active admin E. See [Break-glass](#break-glass).  |
| `resolay-server admin transfer-break-glass --to E` | Makes another user with a password the break-glass admin, in place of the current one.   |
| `resolay-server admin deactivate --email E`        | Deactivates any user, the break-glass admin included, and ends their access.             |
| `resolay-server admin rotate-vapid-key`            | Replaces the Web Push key pair and deletes every push subscription.                      |

`create` and `reset-password` print a generated password, or read one from stdin with `--password-stdin`.

### Password sign-in

**Password sign-in** under **Settings > Security** is one switch for the whole workspace. While it is on, admins and members alike sign in with a password. While it is off, everyone signs in through an identity provider. It can be off only while an identity provider is enabled, so Resolay refuses to turn it off with none enabled, and refuses to disable or delete the last enabled provider while it is off. A new install has it on. The form that adds an identity provider offers the same choice and applies it together with the new provider.

### Break-glass

When no admin can sign in, an operator with shell access to the server prints a sign-in link for an admin. The server keeps running.

1. Run the command in the server container:
   - Compose: `docker compose exec resolay resolay-server admin break-glass --email you@example.com`
   - Kubernetes: `kubectl exec deploy/<deployment> -- resolay-server admin break-glass --email you@example.com`
2. Open the printed link in a browser within 5 minutes. The page names the admin it signs in as. Press **Sign in as …** to sign in.
3. Fix what is broken, such as the identity provider or the password sign-in switch under **Settings > Security**.

A link signs in only an active admin, checked both when it is printed and when it is used, and it works while password sign-in is off and whether or not the admin has a password. It works once. Opening the page does not use it, only the button does, so a chat or mail preview cannot spend it. A new link for the same admin replaces the previous one. The server stores only a hash of it. An unknown, used, or expired link shows one message.

The audit log records each link printed as a `break-glass` record, each sign-in through a link as a `login` record with `via: "sign-in-link"`, and each refused link as a `login` record with the same `via` and, when the link belonged to someone, a `reason`: `expired`, `not-admin`, or `deactivated`.

### Configuration

| Variable                                | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                          | yes      | Postgres 18 connection string.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RESOLAY_PUBLIC_URL`                    | yes      | External base URL. Used for links and for the `Origin` check on cookie requests. Session cookies are `Secure` when it is `https`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RESOLAY_SECRET_KEY`                    | yes      | 32 bytes in base64. It encrypts webhook signing secrets, chat integration URLs, identity provider client secrets, and the Web Push key. Losing it means rotating all of them. Keep it outside the database backup.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RESOLAY_SETUP_TOKEN`                   | no       | Fixed setup token, at least 16 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `RESOLAY_TRUSTED_PROXIES`               | no       | Comma-separated IPs or CIDRs of your reverse proxies. From these peers only, the server takes the client address from `X-Forwarded-For`, which every failure limit, the [rate limit](#rate-limits) for requests without credentials, and the audit log use. These limits count an IPv6 client by its /64 and an IPv4 client by its address. Behind a tunnel or reverse proxy, list the address the proxy connects from. Without it, every client behind the proxy shares the proxy's address, its failure limits, its 600 requests an hour without credentials, and one queue of password sign-ins, which run one at a time per address. |
| `RESOLAY_ROLE`                          | no       | `all` (default) runs the API and the dispatcher that sends webhooks, chat notifications, email, and push. `api` or `worker` runs one of them, to split processes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RESOLAY_EGRESS_ALLOW`                  | no       | Private-network destinations webhooks and chat notifications may reach. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RESOLAY_MIGRATE`                       | no       | `on` (default) or `off`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RESOLAY_DATABASE_CONNECT_ATTEMPTS`     | no       | Connection attempts at start, 1 to 100, `10` by default. `1` turns the retry off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RESOLAY_DATABASE_CONNECT_WAIT_SECONDS` | no       | Seconds between attempts, 0 to 60, `2` by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RESOLAY_SMTP_URL`                      | no       | SMTP server for email notifications, `smtps://user:password@host:465`, or `smtp://` to upgrade with STARTTLS when the server offers it. Unread notifications go out as one email per person once the oldest is 15 minutes old.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RESOLAY_EMAIL_FROM`                    | no       | The `From` of notification emails, an address or `Name <address>`. With neither set, email is off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PORT`                                  | no       | HTTP port, `3000` by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Web app

The server serves the web app at `RESOLAY_PUBLIC_URL`. Paths under `/api/` belong to the API, and an unknown API path answers `404` with a problem document. The web app has these pages:

- **Setup.** `/setup#token=…` creates the workspace and its first admin, then signs the admin in. When the link has no token, or the server rejects it, the page asks for the token.
- **Sign in.** `/sign-in` shows each enabled single sign-on provider as a **Continue with** button. It takes an email and a password while [password sign-in](#password-sign-in) is on. A refused single sign-on comes back here with the reason. When the account has to link the provider itself, the page links to **Security & access**.
- **Sign-in link.** `/sign-in/link#token=…` opens a [break-glass](#break-glass) link. It names the admin it signs in as, and **Sign in as …** signs in.
- **Invites.** `/invite#token=…` shows the invited email and creates the account from a name, a handle, and a password. While password sign-in is off, the invite asks for single sign-on instead.
- **Email unsubscribe.** `/email-unsubscribe?token=…` is the unsubscribe link of a notification email. It needs no sign-in. **Unsubscribe** turns off notification emails, and **Settings > Notifications** turns them back on.
- **Push notifications.** **Settings > Notifications** has **Turn on push notifications**, a list of your devices with **Remove**, and **Send a test push**. Push needs `https`. On iPhone and iPad it works only after **Add to Home Screen**. A lost `RESOLAY_SECRET_KEY` turns push off until `resolay-server admin rotate-vapid-key`, after which each browser registers again when it next opens Resolay.
- **My tasks.** `/` opens `/my-tasks/assigned`, whose **Assigned** tab lists the open tasks you hold, grouped by status type and sorted by priority. Each row says whether you hold the task as its assignee or as its delegate. Press `j` or `k` to move between rows, and `Enter` to open one.
- **Project.** `/projects/{key}` lists the project's tasks grouped by status, in the project's status order, with each task's holder. `?view=board` shows the same tasks as one column per status, and the **+** at the top of a column starts a new task in that status. **New task** creates a task in the project with a title, a description, a status, a priority, and an assignee.
- **Task.** `/tasks/{identifier}` shows the task with its status, priority, assignee, delegate, and labels, each changed from its menu. **Delegate to…** hands the task to another member with an optional note, and **Hand back** returns it to the assignee. **Move to project…** moves the task to another project you can see, and the page then shows it under its new identifier. Its sub-tasks move along when all of them are in the task's project, not counting archived ones. An agent assignee or delegate shows its owner, as in "Coder · agent of Ada". The relay trail lists every change of the assignee or the delegate with its note. The activity list merges the task's history and comments, and the comment box adds a comment. A run of `agent_progress` comments shows as one row, such as "Coder posted 3 progress updates", which opens to show each one, before and after the task closes.
- **Project settings.** `/projects/{key}/settings` is for project admins and workspace admins. It renames the project and changes its key. A new key changes the identifier of every task in the project, and old identifiers and links keep working. A key that another project uses or used before is refused on the form. The page also adds and removes members and changes their roles, adds, orders, and deletes statuses, and adds label groups and labels. Deleting a status moves its tasks to a status you choose.
- **Security & access.** `/settings/account/security`, under **Account** in the settings. **Sign-in methods** lists your password, your linked single sign-on identities with the email each had when linked, when it was linked, and its last sign-in, and each enabled provider you have not linked. **Link** signs you in at the provider once and returns here with the result. **Unlink** removes an identity, and it is disabled, with the reason, when the identity is your only way to sign in. **Personal API keys** creates keys with a name, full access or only the permissions you pick, and an expiration, then shows the key once. It lists your keys with their prefix, permissions, and last use, and **Revoke** stops a key at once.
- **Security.** `/settings/security` is for workspace admins, who open it from **Administration > Security** in the settings. **Login methods** has the **Password sign-in** switch, which says why it cannot be turned off while no identity provider is enabled. It lists the single sign-on identity providers with each one's redirect URI, and adds, edits, and deletes them. The add form shows the redirect URI as you type the slug, so you can register it at the provider before you save. The client secret never shows again, and **Replace secret** sets a new one.
- **API.** `/settings/api` is for workspace admins, who open it from **Administration > API** in the settings. Its **Webhooks** section lists every webhook with its label, URL, owner, and status. An agent's webhook links to the agent, and its URL is set on the Applications page. **New webhook** takes a label, a URL, the events, and the projects to send, then shows the signing secret once. Each webhook's page edits those fields, turns it on and off with **Enabled**, says why Resolay disabled it after failures or a `410 Gone`, and deletes it. **Rotate secret** shows the new secret once, and both secrets sign deliveries for 24 hours. **Deliveries** lists the newest deliveries first, with older ones on request. **Send ping** queues a test event and shows its number, and **Replay…** sends a range of events again. When retention already removed the first event asked for, it offers the oldest event kept.
- **Applications.** `/settings/applications` is for workspace admins, who open it from **Administration > Applications** in the settings. It lists every agent. **Create agent** takes a name, a handle, and a description, then shows the agent's client ID and client secret once. Each agent shows the person who added it, its client ID with **Rotate secret**, its live access tokens with **Revoke**, and its webhook URL. A new webhook's signing secret shows once. `/agents` opens this page.

A link with an earlier project key or task identifier opens the project or task, and the address bar shows the current key or identifier without adding a history entry. The activity list shows moves between projects, archives and restores, and added or removed dependencies. A dependency names the other task by its identifier while the two are still linked and you can read it, and says "a task" otherwise.

The sidebar on the left shows the workspace menu, then **Inbox** with its unread count, **My tasks**, and the projects you can see under **Projects**, which folds away. The workspace menu opens with the workspace name and holds **Settings**, which opens **Settings > Notifications**, and **Sign out**. On a screen narrower than 768 pixels, the menu button at the top opens the sidebar as a drawer, which closes when you choose a page or press `Esc`.

In the settings, the settings navigation takes the sidebar's place. **Back to app** returns to the page you opened the settings from. **Account** holds **Notifications** and **Security & access**, **Administration** holds **Workspace**, **Members**, **Security**, **API**, and **Applications** for workspace admins, and **Your projects** lists the projects you administer, each opening its project settings. On a narrow screen, **Settings** at the top opens the settings navigation as a drawer and leaves the address as it is.

Next to the workspace menu, or at the top right on a narrow screen, are **Command menu** and **Create new task**:

- **Command menu**, or `Ctrl+K` (`⌘K` on a Mac), goes to Inbox, My tasks, each project you can see, and Settings, and creates a task. On a task page it also opens the task's status or priority picker and subscribes or unsubscribes. Typing searches the tasks you can see by title, or by identifier, including one from before a move or a key change. `↑` and `↓` choose, `Enter` runs the choice, and `Esc` closes the menu. Some browsers keep `Ctrl+K` for their own search box, and the button always works.
- **Create new task**, or `C`, opens **New task** in the project of the page you are on. Elsewhere, choose the project first. Without a chosen status, the task gets the project's first triage status, or its first backlog status. Closing the dialog keeps what you typed until the task is created, you press **Discard**, or you sign out. If the server refuses the task, the dialog keeps everything and shows why next to the field.
- `C`, `J`, and `K` are single-key shortcuts. **Turn off single-key shortcuts** in the command menu turns them off in this browser. Shortcuts never fire while you type in a field or the editor. On a list, `J`, `K`, `↑`, and `↓` move between rows. On the board, they move within the column of the focused card, and `Tab` moves on to the next column. `Enter` opens the focused task.

## API authentication

| Caller  | Credential                                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser | `resolay_session` cookie from `POST /api/v1/auth/login`. It expires 30 days after it was last renewed, and use renews it at most once a day. State-changing requests must send an `Origin` that matches `RESOLAY_PUBLIC_URL`. |
| Scripts | `Authorization: Bearer rsp_…`, a personal access token. Create and revoke tokens from a signed-in session with `POST` and `DELETE /api/v1/me/tokens`. A token expires after 90 days unless set otherwise.                     |
| Agents  | `Authorization: Bearer rso_…`, an access token the agent gets from `POST /oauth/token` with its client ID and secret. See [Agents](#agents).                                                                                  |

Token scopes are `read`, `tasks:write`, `comments:write`, `webhooks:manage`, and `admin`. A token never holds a scope its user lacks. `GET /api/v1/me` answers the caller, a person or an agent, with the `scopes` of the credentials it sent and the `projects` it has joined. Failed sign-ins are limited within any 15 minutes: 10 for one email from one address, 30 for one email from any address, and 100 from one address across all emails. For these limits, an IPv6 address stands for its whole /64. Client authentications at `/oauth/token` have the same three limits for a client ID, counted apart from sign-ins. Past a limit the server answers `429` with `Retry-After` until the oldest counted failure is 15 minutes old, without checking the password or secret.

## Rate limits

Every request to a path under `/api/v1/` or `/oauth/` counts against an hourly limit. A path that differs only by letter case or by repeated slashes, such as `/API/v1/me` or `/api//v1/me`, counts too, although it answers `404`. A request refused for its `Origin` counts as well.

| Caller                                                     | Requests per hour | Counted per                                          |
| ---------------------------------------------------------- | ----------------- | ---------------------------------------------------- |
| A person with a personal access token                      | 2,500             | person, across all of the person's tokens            |
| An agent with an access token                              | 5,000             | agent                                                |
| No credentials, or credentials the server does not accept  | 600               | client address, an IPv6 address standing for its /64 |
| A person signed in to the web app, with the session cookie | not limited       |                                                      |

- **Refill.** The allowance refills continuously, not at the top of the hour: one request every 1.44 seconds for a person, every 0.72 seconds for an agent, and every 6 seconds for an address.
- **Headers.** Each counted answer carries `X-RateLimit-Requests-Limit`, `X-RateLimit-Requests-Remaining`, and `X-RateLimit-Requests-Reset`, the time at which the whole limit is available again, in UTC epoch milliseconds.
- **Over the limit.** The server answers `429` with the problem type `urn:resolay:problem:rate-limited` and `Retry-After`, the seconds until one request fits. `/oauth/token` and `/oauth/revoke` count per client address and answer `429` with `{ "error": "invalid_request", "error_description": "Rate limited" }` and `Retry-After`.
- **Not counted.** Requests with a valid session cookie, the web app's pages and static files, `/healthz`, and `/readyz`.
- **Client address.** Behind a reverse proxy, set `RESOLAY_TRUSTED_PROXIES`. Without it, every client shares the proxy's address and its 600 requests an hour, and sign-in stops for everyone once they are spent. The server reads `X-Forwarded-For` from the right and takes the first entry that is not a trusted proxy. When that entry is not a bare IP address, such as `unknown` or an address with a port, it counts the last trusted proxy instead and reads no further left.
- **Cleanup.** Every process that serves the API deletes, once a minute, the counters of callers that sent nothing for an hour. It needs no process with the role `worker`.
- **Test push.** `POST /api/v1/me/push-subscriptions/test` allows three requests a minute. Its answers carry `X-RateLimit-Endpoint-Requests-Limit`, `X-RateLimit-Endpoint-Requests-Remaining`, `X-RateLimit-Endpoint-Requests-Reset` in UTC epoch milliseconds, and `X-RateLimit-Endpoint-Name: pushSubscriptionTest`.

The failed sign-in limits above apply as well, and answer `429` with the problem type `urn:resolay:problem:too-many-attempts`.

## Agents

Each agent has its own account, handle, OAuth client ID and secret, and tokens. People and agents share one set of handles.

- **Create.** Workspace admins install and manage agents, and every `/api/v1/agents` route needs a person with the `admin` scope; anyone else gets `403`. An admin creates an agent with `POST /api/v1/agents` and `{ "handle": "coder", "displayName": "Coder" }`, and is recorded as its `ownerId`, the person who created it. The answer carries the agent's `clientId` and its `clientSecret`, `rss_…`, which appears only there. The server keeps only a hash of the secret. `GET /api/v1/agents` lists every agent. An admin changes `displayName` and `description`, or sets `deactivated`, with `PATCH /api/v1/agents/{id}`. `GET /api/v1/actors` lists agents with their `ownerId`.
- **Tokens.** An agent gets an access token, `rso_…`, from `POST /oauth/token` with OAuth 2.0 client credentials: its client ID and secret in HTTP Basic, or in the `client_id` and `client_secret` form fields, with `grant_type=client_credentials` and the `scope` it needs, separated by spaces or commas. The token lasts 30 days, and `expires_in` gives the seconds it has left. There is no refresh token, so the agent asks for a new token before the old one expires. An agent holds at most `read`, `tasks:write`, and `comments:write`, and asking for more answers `400 invalid_scope`. A token for a different set of scopes revokes the agent's earlier tokens, and an agent keeps at most 1,000 live tokens, revoking the least recently used. The agent revokes one of its own tokens with `POST /oauth/revoke` and `token`. An admin lists the live tokens with `GET /api/v1/agents/{id}/tokens` and revokes one from a signed-in session with `DELETE /api/v1/agents/{id}/tokens/{tokenId}`.
- **Client secret.** An admin rotates the secret from a signed-in session with `POST /api/v1/agents/{id}/rotate-secret`. The new secret appears once, and the old one stops working at once. The rotation also revokes every token the agent holds.
- **Projects.** An agent joins a project like a person, with `PUT /api/v1/projects/{key}/members/{agentId}`, and sees only the projects it has joined. Joining and leaving append `agent.project_access_changed` with `addedProjectIds` and `removedProjectIds`, which reaches the agent and workspace admins. Agents are assigned, delegated, and mentioned like people, and only agents post `agent_progress` comments.
- **Webhook.** An admin sets the agent's webhook URL with `PUT /api/v1/agents/{id}/webhook` and `{ "url": "…" }`. The first `PUT` creates the agent's subscription and answers `201` with its `whsec_…` secret, once. A later `PUT` changes the URL, and resumes a webhook the server disabled as `gone` or `failing`. `GET` reads it and `DELETE` removes it. The webhook sends only events that involve the agent, shown as `filter.involvesOwner: true`: `task.assigned` and `task.delegated` naming it as the previous or current actor, `comment.created` on a task it holds by someone else, a comment event that mentions it, `task.updated` that changes the status of a task it holds by someone else, `task.unblocked` and `task.children_resolved` on a task it holds, and its own `agent.project_access_changed`. An agent without inbound HTTP polls `GET /api/v1/events` instead.
- **Context.** `task.assigned`, `task.delegated`, and a `comment.created` that mentions someone carry `data.context`, so an agent can start from one delivery: the `task`, its `relayTrail` with every note, its `graph` neighbors (parent, children, blockers, and the tasks it blocks), the latest 20 `comments`, and `guidance`, the `agentGuidance` Markdown of the workspace and of the project. A workspace admin sets the workspace's with `PATCH /api/v1/workspace`, and a project admin the project's with `PATCH /api/v1/projects/{key}`. Over 256 KiB, `agent_progress` comments drop first, then other comments, then the description shortens, then notes drop, oldest first, and `truncated` is `true`.
- **Deactivation.** Deactivating an agent returns every task it holds as delegate to that task's assignee, as for a person, and keeps its assignments. Its tokens stop working until it is reactivated, and `POST /oauth/token` answers it with `401 invalid_client`.
- **People only.** Personal access tokens, sign-in identities, agent management, creating projects, and the admin and webhook routes answer an agent with `403`.

## Single sign-on

People can sign in through an OpenID Connect provider. Admins add providers with `POST /api/v1/admin/identity-providers`, choosing a preset: `authentik-oidc` for Authentik, or `generic-oidc` for any provider that supports the authorization code flow with PKCE and a client secret. `GET /api/v1/admin/identity-provider-presets` lists the fields each preset asks for. The client secret is stored encrypted under `RESOLAY_SECRET_KEY` and never returned.

Register this redirect URI at the provider. Each provider in the API also shows it as `redirectUri`:

```
<RESOLAY_PUBLIC_URL>/api/v1/auth/sso/<slug>/callback
```

### Authentik

1. In Authentik, create an OAuth2/OpenID provider with client type Confidential, add the redirect URI above, and pick a signing key.
2. Create an application that uses the provider. Its slug, such as `resolay`, goes into Resolay.
3. Add the provider to Resolay with a personal access token that has the `admin` scope:

```sh
curl https://resolay.example.com/api/v1/admin/identity-providers \
  --header "Authorization: Bearer $RESOLAY_ADMIN_TOKEN" \
  --json '{"preset": "authentik-oidc", "slug": "authentik", "displayName": "Authentik",
           "fields": {"baseUrl": "https://auth.example.com", "applicationSlug": "resolay",
                      "clientId": "…", "clientSecret": "…"}}'
```

Resolay derives the issuer `https://auth.example.com/application/o/resolay/`. Authentik 2025.10 and later send `email_verified: false` unless a scope mapping says otherwise. With the default `emailTrust: "claim"`, people still sign in through linked identities and through JIT without a domain list, but Resolay neither links existing accounts by email, accepts invites, nor applies `jit.allowedDomains` through Authentik. Add a mapping that asserts verified addresses, or set `emailTrust` to `always` if Authentik vouches for every address.

### Generic OIDC

Use the `generic-oidc` preset with `fields` `issuer`, `clientId`, and `clientSecret`. Resolay reads `<issuer>/.well-known/openid-configuration`. Issuers must use `https`, except `localhost` and `127.0.0.1`. If the provider names its claims differently from `email`, `email_verified`, `name`, and `preferred_username`, change `config.claims` with `PATCH /api/v1/admin/identity-providers/{id}`.

### How a sign-in finds its account

The sign-in page starts at `GET /api/v1/auth/sso/<slug>/start`, and `GET /api/v1/instance` lists the enabled providers. When the provider sends the browser back, the first matching rule decides:

1. An identity already linked to this provider signs in its user, unless the user is deactivated.
2. A trusted email that belongs to a member links the identity and signs the member in, unless the member already has another identity at this provider. Admins are refused and link the provider from **Settings > Security & access** instead. The break-glass admin never signs in through single sign-on.
3. A trusted email with a pending invite creates the account with the invite's role. This works with JIT off, and it is how invited people join while password sign-in is off.
4. With JIT on, a new member account is created. When `jit.allowedDomains` is not empty, only a trusted email in one of those domains qualifies. JIT never creates a second account for an email that already has one.
5. Anything else is refused. The browser goes to `/sign-in?denied=<reason>`, such as `invite-required`, and the page shows why.

Before these rules, the callback refuses a sign-in with `state-mismatch` when the provider answers a different sign-in than the one the browser started, and with `provider-disabled` when the provider is no longer enabled. These refusals also go to `/sign-in?denied=<reason>`.

`emailTrust` decides which emails are trusted: `claim` trusts the provider's `email_verified`, `always` trusts every email, and `never` trusts none. Sign-in never changes a role.

A signed-in person links another provider from **Settings > Security & access**, or from a browser session with `POST /api/v1/me/identities/<slug>/link`. The answer is `{ "authorizationUrl": "…" }`. Send the browser there, and the callback links the identity only when it arrives with the same session. Without that session, the callback refuses the link with `session-changed` and sends the browser to `/sign-in?denied=session-changed`. Otherwise it sends the browser to `/settings/account/security?link=<slug>&result=<result>`, where `result` is `linked`, `failed` when the provider refused or could not be reached, or the reason the link was refused. The break-glass admin is refused before any redirect. An account has at most one identity at each provider, and can link identities at several providers. Linking the same identity again changes nothing. Linking a different identity at a provider the account already has is refused with `provider-already-linked`, and linking an identity that belongs to another account with `identity-in-use`. `GET /api/v1/me/identities` lists links, and `DELETE /api/v1/me/identities/{id}` removes one from a browser session. Resolay refuses to remove the last way into an account: another identity at an enabled provider, or a password while password sign-in is on. `GET /api/v1/me` says with `hasPassword` whether the person has a password.

The auth audit log records every sign-in as `sso-login` and every link as `sso-link`, with outcome `success`, `failure` when the provider refused or could not be reached, or `denied` with its `reason`. The reasons include `state-mismatch`, `session-changed`, and `provider-disabled`. Every unlink is recorded as `sso-unlink`, with outcome `success`, or `denied` with reason `last-sign-in-method`.

Identity subjects belong to the provider's issuer, so a provider's `config.issuer` cannot change while identities are linked to it. Add a new provider instead. Deleting a provider removes its linked identities. Resolay refuses it with `409 identity-provider-in-use` while an active person linked to it has no identity at another enabled provider, and no password while password sign-in is on.

## Projects

Work lives in projects. A project key has 2 to 10 uppercase letters and digits and starts with a letter, such as `ENG`.

- **Name and key.** A project admin or a workspace admin renames a project or changes its key with `PATCH /api/v1/projects/{key}` and `{ "name": "…", "key": "CORE" }`, the first project included. A new key changes the identifier of every task in the project, so `ENG-12` becomes `CORE-12`, and every earlier identifier keeps resolving to the same task. A key stays reserved for the project that used it: the project may switch back to it, and another project that asks for it gets `409 project-key-taken`. Project paths accept any key the project has had, and answers carry the current one.

- **Access.** People and agents see a project only after they join it. `GET /api/v1/projects` lists the caller's projects, and a project the caller has not joined answers `404`. Workspace admins see and manage every project without joining it.
- **Roles.** Any user with the `tasks:write` scope creates a project with `POST /api/v1/projects` and becomes its first project admin. A project admin edits the project with `PATCH /api/v1/projects/{key}` and manages its members, statuses, and labels. `PUT /api/v1/projects/{key}/members/{actorId}` with `{ "role": "admin" }` or `{ "role": "member" }` adds a member or changes the role. A plain member who calls a settings route gets `403`. Any member can leave with `DELETE /api/v1/projects/{key}/members/{actorId}` on their own ID.
- **Statuses.** A new project starts with Backlog, Todo, In Progress, Done, and Canceled. Each status has a type that never changes: `triage`, `backlog`, `unstarted`, `started`, `completed`, or `canceled`. Positions count from 0 without gaps, and a new or moved status shifts the others. A project keeps at least one status of every type except `triage`. `DELETE /api/v1/statuses/{id}?moveTo={id}` names the status of the same project that receives the tasks. Each moved task gets a history entry and `task.updated`, as if you had changed its status.
- **Labels.** A label group or label belongs to one project, or to the whole workspace when it has no `projectId`. Workspace-wide ones need a workspace admin. `GET /api/v1/labels?project=ENG` lists the workspace-wide labels and those of `ENG`. A label belongs to the same scope as its group: a project label to a group of its project, a workspace-wide label to a workspace-wide group. Labels of two projects may share a name, but a project label never shares a name with a workspace-wide label, and the same holds for groups. A name already in use answers `409 name-taken`. When project labels hold the name of a new workspace-wide label, or the new name of a renamed one, `POST /api/v1/labels` or `PATCH /api/v1/labels/{id}` with `replaceProjectLabels: true` converts them: each task that carried one carries the workspace-wide label instead, with a history entry, and the project labels are deleted. The conversion answers `409 labels-would-share-group` when one of those tasks already carries another label of the workspace-wide label's group. A project label ignores `replaceProjectLabels`. `PATCH /api/v1/labels/{id}` with a `groupId` moves a label into that group, and `null` takes it out of its group. The move answers `409 labels-would-share-group` with the identifiers in `tasks` when a task would then carry two labels of the group. Deleting a label first removes it from every task, with a history entry for each.
- **People.** `GET /api/v1/actors` lists active humans and agents for pickers and mentions.

## Tasks

A task gets its project's next number, such as `ENG-42`. Every task route takes the UUID or any identifier the task has had, and answers carry the current identifier. A number is never used twice in a project.

- **Move.** `PATCH /api/v1/tasks/{ref}` with `projectId` moves the task to another project you belong to (any project, for a workspace admin). The task gets that project's next number, and its old identifier keeps resolving to it. Unless the same write names them, the status becomes the project's status of the same name, else its first status of the same type, else its first status of the nearest type; labels of the old project are dropped and workspace-wide labels stay; an assignee or delegate who is not an active member of the new project is cleared. When the write names no `statusId`, a completed or canceled task gets a completed or canceled status, and a workspace admin who is not a member of the new project moves an open task into its first `triage` status, when it has one. The parent and the dependencies stay. The sub-tasks move along when every sub-task that is not archived is in the task's project, and each moved sub-task applies the same rule to its own sub-tasks. A moved sub-task changes as if it moved alone, so the other fields of the write apply only to the task you named. The task you named takes the first new number, then its sub-tasks take the next ones, level by level in ID order. Each moved task gets one history entry with the old and new `projectId` and `identifier`, and its events belong to the new project, so members of the old project who are not in the new one stop seeing the task. The answer is the task you named.

- **Create and edit.** `POST /api/v1/tasks` with `projectId` and `title` creates a task. Without `statusId` it starts in the project's first `triage` status, or its first `backlog` status when the project has no triage. `PATCH /api/v1/tasks/{ref}` changes `title`, `description`, `statusId`, `priority` (0 none, 1 urgent to 4 low), `assigneeId`, `delegateId`, `parentId`, `labelIds`, and `dueOn`. Any project member, and any workspace admin, may change any field. Both answer `{ task, change }`, where `change` is the history entry of the write's field changes, or `null` when no field changed.
- **Assignee and delegate.** The assignee owns the task. The delegate is the actor who works on it now. `holderId` is the delegate, or the assignee when the task has no delegate. A write that changes either field is a hand-off, between people and agents alike. Setting `delegateId` to `null` hands the task back to the assignee, and setting it to the assignee stores `null`. A new assignee or delegate must be an active member of the task's project, or the write answers `422 actor-not-member`. A `handoffNote` on the same write becomes a `handoff` comment linked to that write. A note on a write that hands nothing off answers `422 handoff-without-change` with the current `assigneeId` and `delegateId`.
- **Leaving.** When an actor leaves a project, every task there that they delegate goes back to its assignee, open or closed, with a note from the `system` actor. Deactivating a user does the same in every project. Assignments stay.
- **Status.** Any status of the project may follow any other. Entering a `completed` or `canceled` status sets `completedAt` or `canceledAt`, and leaving it clears the time.
- **Labels.** A task carries workspace-wide labels and labels of its own project, at most one from each label group.
- **Sub-tasks.** `parentId` takes the UUID or identifier of another task you can read, in any project. A task cannot become its own ancestor, and such a write answers `409 task-tree-cycle`. Every task read includes `childCounts`, the number of children in each status type. When a status change completes or cancels the last open child of a task, `task.children_resolved` fires for the parent.
- **Dependencies.** `POST /api/v1/tasks/{ref}/dependencies` with `{ "blockerId": "ENG-7" }` makes the task wait for `ENG-7`, which may be in another project you can read. `DELETE /api/v1/tasks/{ref}/dependencies/{blockerRef}` removes the edge. A task write edits several edges at once: `POST /api/v1/tasks` and `PATCH /api/v1/tasks/{ref}` take `blocks` and `blockedBy`, lists of the tasks this task blocks and of its blockers, and `PATCH` also takes `removeBlocks` and `removeBlockedBy`. Removals apply first, so one `PATCH` can reverse an edge. Each edge behaves as with the dependency routes, and any refused edge refuses the whole write. Each added or removed edge records its own history entries, so a write that only edits dependencies answers `change: null`. An edge that would close a loop answers `409 dependency-cycle`, and its `cycle` lists the tasks around the loop. An open task reads `isBlocked: true` while one of its blockers is open. When its last open blocker is completed or canceled, or that blocker's edge is removed, `task.unblocked` fires with every blocker and its status type. Nothing fires when a task becomes blocked.
- **Graph.** `GET /api/v1/tasks/{ref}/graph?direction=both&depth=2&edges=parent,blocks` returns `{ nodes, edges, truncated }` for the tasks around this one, at most 500 nodes. The walk does not go past a task you cannot read. `direction=up` walks to parents and blockers, and `down` walks to children and blocked tasks. `order=topological` puts every blocker before the tasks it blocks.
- **Tasks you cannot read.** Parents, children, and dependencies may cross projects. Wherever a response or an event would name a task you cannot read, such as a graph node, the `cycle` of `dependency-cycle`, or the `blockers` of `task.unblocked` and the `children` of `task.children_resolved`, it shows `{ "id": "…", "hidden": true }` instead, with no identifier, title, or status. History entries name such tasks by ID only.
- **Comments.** `POST /api/v1/tasks/{ref}/comments` with `{ "body": "…" }` posts a comment, and `parentId` makes it a reply to another comment of the task. `comment.created` lists the actors it mentions as `@handle`. Only agents post `"type": "agent_progress"`. A `handoff` comment exists only as the note of a hand-off. The author edits a comment with `PATCH /api/v1/comments/{id}` and deletes it with `DELETE`. A deleted comment keeps its place with an empty body and `deletedAt` set.
- **Timeline.** `GET /api/v1/tasks/{ref}/timeline` returns the history entries and the comments in time order, each hand-off note attached to its entry. `?relay=true` returns the relay trail only. `GET /api/v1/tasks/{ref}?include=relay,graph,comments` adds the relay trail, the direct neighbors in the graph, and the latest 20 comments that are not hand-off notes.
- **History and events.** Every write that changes something records one history entry with the old and new value of each changed field. Archive and restore record `archivedAt`, and adding or removing a dependency records `blockerIds` on the waiting task and `blockingIds` on the blocker, so the timeline keeps them after events are pruned. Entries that change the assignee or the delegate form the task's relay trail. Each write appends `task.created` or `task.updated`, then `task.assigned` or `task.delegated` for a hand-off, then `comment.created` for its note.
- **Lists.** `GET /api/v1/tasks` filters by `project`, `status`, `statusType`, `open`, `assignee`, `delegate`, `holder`, `label`, `parent`, `ancestor` (the whole subtree), `blocks` (the task's blockers), `blockedBy` (the tasks it blocks), `blocked`, `priority`, `updatedAfter`, `q`, and `archived`, and sorts by `updatedAt`, `createdAt`, or `priority`, with `-` for descending. `q` searches the title and the description, and an identifier such as `ENG-42` also finds the task it names, current or earlier. Actor filters take `me`. `GET /api/v1/tasks?holder=me&open=true` is your inbox.
- **Archive.** `POST /api/v1/tasks/{ref}/archive` hides a task from lists, and `POST /api/v1/tasks/{ref}/restore` brings it back. `archived=true` lists archived tasks. Tasks are never deleted. An archived task keeps its status, so an archived open blocker still blocks, and an archived open child still counts as open.
- **Safe retries.** Task responses carry `ETag: "<version>"`. A `PATCH` with `If-Match` answers `412` when the task changed since that version. Task writes accept an `Idempotency-Key` header. A retry with the same key and body within 24 hours returns the first answer with `Idempotency-Replayed: true` and writes nothing again. The same key with another body answers `422`. A key whose first request is still running answers `409`.

## Events and webhooks

Every change appends events to one ordered log. Each event has a `seq` that is gapless and becomes visible in commit order, so "the last `seq` I processed" is a safe cursor.

- **Visibility.** A person or an agent reads events about themselves and events of the projects they belong to. A member removed from a project also reads the `project.member_removed` event about their own removal, and nothing of the project after it. Workspace admins read every event.
- **Pull.** `GET /api/v1/events?after=<seq>&types=actor.*&limit=100` returns `{ data, lastSeq }`, filtered to what the caller may read. Pass `lastSeq` as the next `after`. Events are kept for 90 days. Asking for a pruned range answers `410` with `oldestSeq`.
- **Push.** Admins create subscriptions with `POST /api/v1/webhooks`. A subscription receives events appended after its creation. Deliveries follow [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks), so any Standard Webhooks library verifies them with the `whsec_…` secret returned once at creation. Extra headers are `resolay-event-type`, `resolay-event-seq`, `resolay-delivery-attempt`, and `resolay-prev-seq`, the `seq` of the previous event sent to this subscription (`0` for none). The header is absent when the server cannot vouch for it, for replayed events that were never queued before, and after retention pruned events the subscription had not read yet; resynchronize from `GET /api/v1/events` then. A gap in that chain means a missed event, which `GET /api/v1/events` or `POST /api/v1/webhooks/{id}/replay` fills.
- **Filters.** `filter.types` takes event types or globs, such as `status.*`. `filter.projectIds` limits a subscription to those projects and drops events outside projects. Both are empty by default, which sends every event the owner may read.
- **Retries.** A `2xx` within 15 seconds counts as delivered. Other answers retry after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, and 24 h, ±20%, honoring `Retry-After` on `429`, `502`, and `504`. After the tenth failure the subscription is disabled as `failing`. A `410` disables it as `gone`. Both append a `webhook.disabled` event. `PATCH` with `disabledReason: null` resumes from where it stopped.
- **Receivers** should verify the signature on the raw body, reject timestamps more than 5 minutes off, dedupe on `webhook-id`, and answer `2xx` before processing.

### Outbound address rule

Webhook and chat integration URLs must use `https`, and the server refuses to connect to loopback, private, link-local, and shared ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `0.0.0.0/8`, `::1`, `::`, `fc00::/7`, `fe80::/10`, and their IPv4-mapped forms). It checks the address it actually connects to on every send, and once when a URL is saved. To allow a destination on your network, list it in `RESOLAY_EGRESS_ALLOW`, comma-separated:

```sh
RESOLAY_EGRESS_ALLOW=agents.lan,*.internal,10.0.5.0/24,fd00:1::/64
```

Entries are IP addresses, CIDR blocks, exact hostnames, or `*.suffix` names. A listed destination may also use plain `http`. The server refuses to start when an entry does not parse, and names it. Saving a URL the rule blocks answers `422 egress-blocked`, and a blocked send is recorded as a failed attempt whose `lastError` in `GET /api/v1/webhooks/{id}/deliveries` is `egress-blocked`.

## Chat notifications

Resolay posts to Discord and Slack through their incoming webhooks. The URL is the credential for the channel, so it is stored encrypted under `RESOLAY_SECRET_KEY` and never returned: answers show its host and its last four characters.

- **Project channels.** A project admin or a workspace admin connects one with `POST /api/v1/projects/{key}/chat-integrations` and `{ "target": "discord", "url": "…" }`. It posts the events of that project alone. Without `types` it posts the default set: `task.created`, `task.assigned`, `task.delegated`, `task.unblocked`, `task.children_resolved`, and the `task.updated` that completes or cancels a task. `types` picks other event types instead, and `task.updated` still posts only when it closes the task.
- **Personal channels.** A person connects their own with `POST /api/v1/me/chat-integrations` and `{ "target": "slack", "url": "…", "mentions": true }`. It posts when someone else makes them the holder of a task, and with `mentions: true` when a comment mentions them. One write that changes the assignee and the delegate posts one message. It posts only events that person may read. Agents have webhooks instead, and answer `403 humans-only` here.
- **Managing.** `GET` on the same two paths lists them. `PATCH /api/v1/chat-integrations/{id}` replaces the `url`, changes `types` or `mentions`, and sets `disabledReason` to `"paused"` or `null`. `DELETE` removes one. `POST /api/v1/chat-integrations/{id}/ping` posts `Resolay is connected to this channel.` to that channel alone, so you can check its URL. A project channel is managed by the project's admins and by workspace admins, a personal channel by its owner, and everyone else gets `404`.
- **Delivery.** A `2xx` counts as delivered. A chat message loses its value within the hour, so attempts come immediately, then after 5 s, 5 min, and 30 min, ±20%, honoring `Retry-After` on `429` and Discord's `retry_after` body. After the fourth failure the integration is disabled as `failing`. A channel webhook that is gone disables it as `gone`: Discord answers `404` or `410`, and Slack answers `no_service`, `no_active_hooks`, `invalid_token`, `team_disabled`, `channel_not_found`, or `channel_is_archived`. Slack's `403 action_prohibited` is an admin restriction, so it retries instead.
- **Pause and resume.** `disabledReason: "paused"` stops posting. `null` posts again from the events appended after it, dropping what queued up, because an hour-old backlog is noise. There is no replay.
- **Addresses.** A chat URL passes the same [outbound address rule](#outbound-address-rule) as a webhook URL, once when it is saved and again on every send.

## SDK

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
- **Errors.** An answer outside `2xx` throws a `ProblemError` that carries the problem document. `isProblem(error, slug)` tests for one problem type.
- **Pages.** `requestAll` follows `nextCursor` and returns the items of every page.
- **Idempotency-Key.** Every `POST`, and every write whose route takes an `Idempotency-Key` header, sends a new random key. To retry with the same key, pass it in `headers: { "idempotency-key": key }`.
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

## MCP

`resolay mcp` serves Resolay's tools to an MCP client over stdio. It reads `RESOLAY_URL`, and an agent's client ID and secret or a person's token:

| Variable                | Value                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `RESOLAY_URL`           | The server's URL.                                                                                   |
| `RESOLAY_CLIENT_ID`     | An agent's client ID.                                                                               |
| `RESOLAY_CLIENT_SECRET` | The agent's client secret, `rss_…`.                                                                 |
| `RESOLAY_TOKEN`         | A person's personal access token, `rsp_…`.                                                          |
| `RESOLAY_HEADERS`       | Extra request headers, `name=value` pairs separated by commas, for a server behind an access proxy. |

With a client ID and secret, it gets and renews `rso_…` tokens from `POST /oauth/token` as the [SDK](#sdk) does.

Each tool makes one API call. Its input is the call's path parameters, query, and body in one object, with the route's own schemas. A tool answers with the JSON of the API's response. A problem from the API comes back as a tool error that carries the problem document. Input that the route's schema refuses comes back as a tool error, and the tool makes no call.

| Tool                 | API call                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_task`           | `GET /api/v1/tasks/{ref}`. `id` is the task's identifier, such as `ENG-42`, or its UUID. `include` is the query parameter.                                        |
| `list_tasks`         | `GET /api/v1/tasks`, with the same filters.                                                                                                                       |
| `save_task`          | `POST /api/v1/tasks` without `id`. `PATCH /api/v1/tasks/{ref}` with `id`.                                                                                         |
| `list_comments`      | `GET /api/v1/tasks/{ref}/comments`, with the task in `taskId`.                                                                                                    |
| `save_comment`       | `POST /api/v1/tasks/{ref}/comments` without `id`, with `taskId`, `body`, `type`, and `parentId`. `PATCH /api/v1/comments/{id}` with `id` and `body`.              |
| `delete_comment`     | `DELETE /api/v1/comments/{id}`.                                                                                                                                   |
| `list_projects`      | `GET /api/v1/projects`.                                                                                                                                           |
| `get_project`        | `GET /api/v1/projects/{key}`, with the key in `query`.                                                                                                            |
| `list_task_statuses` | `GET /api/v1/projects/{key}/statuses`, with the key in `project`.                                                                                                 |
| `get_task_status`    | `GET /api/v1/projects/{key}/statuses`, with the key in `project`. Answers the status whose ID is `id` or whose name is `name`, or a tool error when none matches. |
| `list_task_labels`   | `GET /api/v1/labels`.                                                                                                                                             |
| `save_task_label`    | `POST /api/v1/labels` without `id`. `PATCH /api/v1/labels/{id}` with `id`.                                                                                        |
| `list_users`         | `GET /api/v1/actors`.                                                                                                                                             |
| `get_user`           | `GET /api/v1/actors/{id}`, with the ID in `query`.                                                                                                                |
| `whoami`             | `GET /api/v1/me`.                                                                                                                                                 |
| `get_workspace`      | `GET /api/v1/workspace`.                                                                                                                                          |
| `get_notifications`  | `GET /api/v1/notifications`, with `cursor`, `limit`, and `unreadOnly`, a boolean.                                                                                 |
| `mark_notification`  | `PATCH /api/v1/notifications/{id}`, with `read` and `snoozedUntilAt`. A `snoozedUntilAt` of `null` unsnoozes the notification.                                    |

`get_notifications` and `mark_notification` work with a person's `RESOLAY_TOKEN`. With an agent's client ID and secret, they answer the API's `humans-only` problem.

To add Resolay to an MCP client, run `pnpm build` and point the client at the built binary:

```json
{
  "mcpServers": {
    "resolay": {
      "command": "node",
      "args": ["/path/to/resolay/packages/cli/dist/main.js", "mcp"],
      "env": {
        "RESOLAY_URL": "https://resolay.example.com",
        "RESOLAY_CLIENT_ID": "<agent client ID>",
        "RESOLAY_CLIENT_SECRET": "<agent client secret>"
      }
    }
  }
}
```

For a server behind an access proxy, `RESOLAY_HEADERS` carries the headers the proxy requires. Behind Cloudflare Access with a service token, the `env` is:

```json
{
  "RESOLAY_URL": "https://resolay.example.test",
  "RESOLAY_CLIENT_ID": "<agent client ID>",
  "RESOLAY_CLIENT_SECRET": "<agent client secret>",
  "RESOLAY_HEADERS": "CF-Access-Client-Id=<service token client ID>,CF-Access-Client-Secret=<service token client secret>"
}
```

Percent-encode a `,` or `%` in a value as `%2C` or `%25`.

## CLI

`pnpm build` builds the `resolay` binary at `packages/cli/dist/main.js`.

| Command             | Does                                              |
| ------------------- | ------------------------------------------------- |
| `resolay mcp`       | Serves the MCP tools over stdio. See [MCP](#mcp). |
| `resolay --help`    | Prints the usage.                                 |
| `resolay --version` | Prints the version.                               |

`resolay mcp` writes only MCP messages to stdout. When the [MCP](#mcp) variables are missing, conflict, or are malformed, it prints one line to stderr that names what to set and exits with status 2.

## Development

Requires Node.js 26 and pnpm 12. Tests start an embedded Postgres 18, so they need no Docker.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/server db:generate   # generate a migration after changing apps/server/src/db/schema.ts
pnpm build   # build the packages, the server, and the web app
pnpm e2e   # run the Playwright tests in apps/web/e2e against the build
```

CI fails when `openapi.json` or the migrations differ from what these commands generate.

`pnpm e2e` starts an embedded Postgres and the built server on port 4319. Set `RESOLAY_E2E_PORT` to use another port. Install the browser once with `pnpm --filter @resolay/web exec playwright install chromium`. To run one file, name it, as in `pnpm e2e first-run`.

To work on the web app with hot reload, start the server on port 3000 with `RESOLAY_PUBLIC_URL=http://localhost:5173`, then run `pnpm --filter @resolay/web dev`. Vite serves the app on port 5173 and forwards `/api` to the server.

[TESTING.md](TESTING.md) describes the agent end-to-end test across two hosts and the agent outage test.
