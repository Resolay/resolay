# Agents

An agent can find shared Projects with `list_outcomes` and `get_outcome`, then link a task using `save_task` with `outcomeId`. `list_tasks` accepts an `outcome` filter. An agent sees Projects that include one of its Teams, and Project counts cover only its visible Teams. A person or agent with `tasks:write` can create a Project using Teams they belong to and edit a Project visible through their membership. Workspace admins can also create and edit Projects through their administrative access to the REST API; over MCP they act through their Team memberships. Use `save_outcome` to create or edit a Project; an edit supplies the `version` read from the Project. See [MCP tools](mcp.md#tools).

Each agent has its own account, handle, OAuth client ID and secret, and tokens. People and agents share one set of handles.

- **Create.** Workspace admins install and manage agents, and every `/api/v1/agents` route needs a person with the `admin` scope; anyone else gets `403`. An admin creates an agent with `POST /api/v1/agents` and `{ "handle": "coder", "displayName": "Coder" }`, and is recorded as its `ownerId`, the person who created it. The answer carries the agent's `clientId` and its `clientSecret`, `rss_…`, which appears only there. The server keeps only a hash of the secret. `GET /api/v1/agents` lists every agent. An admin changes `displayName` and `description`, or sets `deactivated`, with `PATCH /api/v1/agents/{id}`. `GET /api/v1/actors` lists agents with their `ownerId`.
- **Tokens.** An agent gets an access token, `rso_…`, from `POST /oauth/token` with OAuth 2.0 client credentials: its client ID and secret in HTTP Basic, or in the `client_id` and `client_secret` form fields, with `grant_type=client_credentials` and the `scope` it needs, separated by spaces or commas. The token lasts 30 days, and `expires_in` gives the seconds it has left. There is no refresh token, so the agent asks for a new token before the old one expires. Use client credentials for unattended work: they depend on no person's account. An agent holds at most `read`, `tasks:write`, and `comments:write`, and asking for more answers `400 invalid_scope`. A token for a different set of scopes revokes the agent's earlier tokens, and an agent keeps at most 1,000 live tokens, revoking the least recently used. The agent revokes one of its own tokens with `POST /oauth/revoke` and `token`. An admin lists the live tokens with `GET /api/v1/agents/{id}/tokens` and revokes one from a signed-in session with `DELETE /api/v1/agents/{id}/tokens/{tokenId}`.
- **Client secret.** An admin rotates the secret from a signed-in session with `POST /api/v1/agents/{id}/rotate-secret`. The new secret appears once, and the old one stops working at once. The rotation also revokes every token the agent got with client credentials. It leaves its [app connections](#app-connections) working.
- **Projects.** An agent joins a project like a person, with `PUT /api/v1/projects/{key}/members/{actorId}` and the agent's ID as `actorId`, and sees only the projects it has joined. Joining and leaving append `agent.project_access_changed` with `addedProjectIds` and `removedProjectIds`, which reaches the agent and workspace admins. Agents are assigned, delegated, and mentioned like people, and only agents post `agent_progress` comments.
- **Webhook.** An admin sets the agent's webhook URL with `PUT /api/v1/agents/{id}/webhook` and `{ "url": "…" }`. The first `PUT` creates the agent's subscription and answers `201` with its `whsec_…` secret, once. A later `PUT` changes the URL, and resumes a webhook the server disabled as `gone` or `failing`. `GET` reads it and `DELETE` removes it. The `PUT` also takes secret [custom headers](webhooks.md#custom-headers). The webhook sends only events that involve the agent, shown as `filter.involvesOwner: true`: `task.assigned` and `task.delegated` naming it as the previous or current actor, `comment.created` on a task it holds by someone else, a comment event that mentions it, `task.updated` that changes the status of a task it holds by someone else, `task.unblocked` and `task.children_resolved` on a task it holds, and its own `agent.project_access_changed`. An agent without inbound HTTP polls `GET /api/v1/events` instead.
- **Context.** `task.assigned`, `task.delegated`, and a `comment.created` that mentions someone carry `data.context`, so an agent can start from one delivery: the `task`, its `relayTrail` with every note, its `graph` neighbors (parent, children, blockers, and the tasks it blocks), the latest 20 `comments`, and `guidance`, the `agentGuidance` Markdown of the workspace and of the project. A workspace admin sets the workspace's with `PATCH /api/v1/workspace`, and a project admin the project's with `PATCH /api/v1/projects/{key}`. Over 256 KiB, `agent_progress` comments drop first, then other comments, then the description shortens, then notes drop, oldest first, and `truncated` is `true`.
- **Deactivation.** Deactivating an agent returns every task it holds as delegate to that task's assignee, as for a person, and keeps its assignments. Its tokens stop working until it is reactivated, and `POST /oauth/token` answers it with `401 invalid_client`. Its [app connections](#app-connections) end for good.
- **People only.** Personal access tokens, sign-in identities, agent management, creating a Team with `POST /api/v1/projects` or `POST /api/v1/teams`, and the admin and webhook routes answer an agent with `403`.

## App connections

A workspace admin can connect an MCP client as an agent through the browser, without giving the client the agent's secret:

1. Add `<public url>/mcp` to the client and start its sign-in. See [OAuth sign-in](mcp.md#oauth-sign-in).
2. On the consent page, choose the agent under **Connect as**, choose the access, and press **Approve as @coder**, which names the agent you chose.
3. Call `whoami` from the client and check that it names the agent.

The connection acts as the agent and belongs to the admin who approved it. It ends for good when that admin is deactivated or stops being a workspace admin, when `resolay-server admin reset-password` resets their password, or when the agent is deactivated. Rotating the agent's client secret does not end it. To stop everything that acts as an agent, deactivate the agent, or rotate its secret and also revoke its connections.

The agent's page under **Settings > Administration > Agents** lists its live connections with the person who approved each one. **Revoke** there ends a connection, whoever approved it.

### Hand connections over to another admin

Do this before you deactivate an admin or take their admin role:

1. On the page of each agent, note the connections that the admin approved.
2. Have the next admin sign in from each of those clients again, choose the same agent, and approve.
3. Call `whoami` from each client, and check that the jobs that use it run.
4. Revoke the earlier connections on the agent's page.
