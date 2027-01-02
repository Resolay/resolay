# Upgrade

Workspace owners now need to join a private team to open its pages or read its tasks through an `admin` token. Until they join, its work no longer appears in search, the event log, older webhooks they created, inbox notifications, push or email. Select **Teams > Teams you can join** and confirm **Join** to regain access. Members will see that you joined. An older webhook created by a person sends events only while its creator is a workspace owner or admin. The upgrade adds no memberships and changes no stored data for this rule. You can put the previous server version back without changing the database.

An upgrade replaces the image. The server migrates the database when the new version starts.

The steps use exact versions of the form `X.Y.Z`, so that the server, the agents' side, and a rollback all name the same release.

When you run several replicas, stop every replica older than 0.5.0 before anyone uses one of these features. An older replica fails on them or ignores them:

- Two-factor authentication: it signs people in with the password alone.
- OAuth connections of MCP clients: it answers their requests with `401`.
- Links from tasks to Projects: moving a linked task to a team outside the Project fails.
- SAML and Okta providers: sign-in through them fails.
- [Custom headers](../webhooks.md#custom-headers) on a webhook: it sends deliveries without them.

Stop every replica older than 0.6.0 before an admin uses one of these:

- [Connections that act as an agent](../agents.md#app-connections): it answers their requests with `401`, and reads them as connections of the admin who approved them.
- [Audit log retention](audit-log.md#retention): it still deletes entries after 90 days, and drops the setting when it saves another workspace setting.

Stop every replica older than 0.7.0 before an owner changes one of these settings:

- [Who can create teams](../guide/teams.md#create-a-team): it lets everyone create teams, and drops the setting when it saves another workspace setting. No audit entry records that. A page of audit entries that holds a change of the setting fails with `500` there.
- [Password sign-in](../sign-in/password.md#turning-it-off): it turns it off without ending a session and without asking for a linked owner. The sessions that it opens do not record how they were opened, so turning the switch off ends them too.

Stop them as well before a workspace owner connects the server to GitHub. A page of audit entries that holds an entry about the [GitHub connection](audit-log.md#github-connection) fails with `500` on an older replica.

Stop every replica older than 0.8.0 before a workspace owner connects the server to GitHub, or before 0.8.0 starts if the server is connected already. `GET /api/v1/events` and a webhook delivery that meet a [`pull_request.updated`](../webhooks.md#pull-request-updates) event fail on an older replica. The Inbox of a server, and the SDK, MCP server, and CLI, of version 0.7.0 or earlier do not know the new notification types either, so update them together with the server.

Stop every replica older than 0.9.0 before 0.9.0 starts. The upgrade fills the times that tasks entered their status and got their current holder. An older replica can leave those times wrong when it creates a task or changes its status, assignee, or agent.

Stop every 0.9.0 process before 0.10.0 serves requests. On 0.9.0, saved views with **Holder** or **Pull request** filters fail to load, and display defaults omit **Holder** grouping. Old browser tabs and SDKs fail to read defaults with that grouping. Deleting a resolved comment fails, as do event reads and webhook deliveries that reach a [`comment.resolution_changed`](../webhooks.md#comment-thread-resolution) event. The old pull request worker counts merges into other branches even when **Only merges into the default branch** is on. The migration locks the `comment` table while it validates the new constraints.

Stop every server older than 0.30.0 before anyone creates an [initiative](../guide/projects.md#plan-an-initiative) or a [milestone](../guide/projects.md#set-a-milestone). An older server moves tasks without recording where a required task was, so their counts can then be wrong. Once one of them exists, do not put the [image alone](#never-go-back-with-the-image-alone) back to a version older than 0.30.0.

A server of version 0.35.1 or earlier shows a workspace view that is grouped by **Project** under **Status type**. When someone chooses **Save** for a new order there, the view loses its Project grouping. Its other settings stay, and so does a grouping that people saved for themselves. To set it again on the newer version, open the view, choose **Project** under **Group by**, then **Save**. If you see the Project groups already, they are a grouping that you saved for yourself, and there is no **Save**. Choose **Status type**, **Save for me**, **Project**, then **Save**.

If you restored the database under 0.30.0, keep people and agents out during the next upgrade. Once the newer version runs, run `docker compose exec resolay resolay-server admin mark-restored`, and only then open access.

From 0.8.0, if the server is connected to GitHub, pull requests that change after the upgrade [link themselves to the tasks they name](../integrations/github.md#links-that-pull-requests-add).

From 0.8.0, linked pull requests also [change the status of their tasks](../integrations/github.md#status-changes). The upgrade itself moves no task whose open pull requests the server has read, and merges from before it count for nothing. To keep the statuses of a team as they are, set all four stages to **No change** on the team’s **Pull requests** settings page.

From 0.7.0 a browser session ends 30 days after its sign-in. Using a session no longer extends it and no longer sets the cookie again, so a script that keeps a session cookie signs in again within 30 days. A sign-in that sends the cookie of a session ends that session. A session from before the upgrade also ends 30 days after its sign-in, but not in the first 7 days after the upgrade unless it would have expired by then. A replica older than 0.7.0 goes on extending the sessions that it serves, so stop it. A session that is past its end is refused as soon as 0.7.0 serves it.

From 0.8.0 a workspace admin is no longer always a workspace owner. Every admin from before the upgrade is an owner, suspended ones included. An admin invite accepted after the upgrade, by password or through single sign-on, makes an admin who is not an owner, and so does `PATCH /api/v1/users/{id}` with `role: "admin"` for a member. A script that needs an owner sends `PATCH /api/v1/users/{id}` with `workspaceRole: "owner"` and an owner's credentials after the invite is accepted. [The REST API](../api.md) lists what only an owner does. Stop every replica older than 0.8.0 before 0.8.0 starts. An older replica answers `200` to a `PATCH /api/v1/users/{id}` that carries only `workspaceRole` and changes nothing. It fails when it demotes an owner, runs setup, or transfers break-glass to a person who is not an owner. A replica of 0.6.0 or earlier also treats every admin as an owner.

The upgrade to 0.8.0 removes `webhooks:manage` from the stored personal API keys of people who are not workspace admins, and revokes a key that held only this scope. To get a key again, such a person creates a new one under **Settings > API keys** with `read` and `webhooks:manage`, which manages the webhooks of the teams where they are a [team owner](../guide/teams.md).

Before you upgrade to 0.7.0, check that `SHOW server_encoding;` prints `UTF8`, because the task search answers an error on a database with another encoding.

1. Note the version that runs now. You need it to go back:

   ```sh
   docker compose exec resolay resolay-server version
   ```

2. Read the notes of each [release](https://github.com/Resolay/resolay/releases) between your version and the new one. A new minor version can carry a breaking change or a migration. [Stability and deprecation](../api.md#stability-and-deprecation) says what can change in the API.
3. [Back up](backup-and-restore.md#back-up) the database, and [test the dump](backup-and-restore.md#test-a-dump) with a restore into a scratch database.
4. Check two settings:
   - `RESOLAY_EGRESS_ALLOW`, if the server reaches an identity provider at a private or loopback address. Without an entry for it, single sign-on through that provider fails. See the [outbound address rule](../webhooks.md#outbound-address-rule).
   - `RESOLAY_TRUSTED_PROXIES`, if the server runs behind a reverse proxy. Without it, all clients share 600 requests an hour without credentials, and once they are spent nobody can sign in. See [Put a reverse proxy with TLS in front](../install/reverse-proxy.md).
5. Set the new version as the `image` of the `resolay` service in `docker/compose.yaml`, as `ghcr.io/resolay/resolay:X.Y.Z`. [RELEASING.md](https://github.com/Resolay/resolay/blob/main/RELEASING.md#images) lists the tags.
6. Pull the image and start it, from the `docker` directory. Start it with the same environment as before: `POSTGRES_PASSWORD`, `RESOLAY_SECRET_KEY`, `RESOLAY_PUBLIC_URL`, and every other variable that you set, with the same `compose.override.yaml`. A different `RESOLAY_SECRET_KEY` leaves the server unable to read its encrypted values. Keep the variables in the `.env` file of the `docker` directory, readable only by you. A variable that is exported in the shell wins over the same variable in `.env`, so `unset` a stale export before you start, or keep the values in `.env` alone:

   ```sh
   docker compose pull resolay && docker compose up --detach --no-build
   ```

   The start runs only when the pull succeeded. `--no-build` makes Compose run the pulled image and never build one from the checkout.

7. Check the result. `/readyz` answers `200` when every migration is applied, and `version` prints the new version:

   ```sh
   curl http://localhost:3000/readyz
   docker compose exec resolay resolay-server version
   ```

8. Update the agents' side in the same step. The SDK, the MCP server, and the CLI carry the server's version. They are not published to a package registry, so build them from the tag of the same version, `vX.Y.Z`:

   ```sh
   git fetch --tags
   git checkout vX.Y.Z
   pnpm install
   pnpm build
   ```

The server applies pending migrations on start, under a Postgres advisory lock, so several replicas can start at once.

## Test an upgrade on a disposable copy

The image brings a check that its server starts on a database and that basic work succeeds: it creates, edits and reads a project and a task through the API. Run it only on a copy that you delete afterwards. It applies pending migrations and leaves a new workspace owner, a team, a project and a task behind.

Run the blocks in one shell, from the `docker` directory. The server can keep running. Every command names the copy through `scratch` and refuses to run while `scratch` is empty.

1. [Back up](backup-and-restore.md#back-up) in the same shell, so that `dump` names the dump file. Then restore it into a scratch database and mark that copy:

   ```sh
   scratch="rehearsal_$(date -u +%Y%m%d_%H%M%S)_$$"
   docker compose exec -T db createdb -U resolay "$scratch" || scratch=
   docker compose exec -T db pg_restore -U resolay --exit-on-error --single-transaction -d "${scratch:?}" < "$dump" &&
     docker compose exec -T db psql -U resolay -d "${scratch:?}" -v ON_ERROR_STOP=1 --single-transaction \
       -c 'CREATE SCHEMA rehearsal' \
       -c 'CREATE TABLE rehearsal.marker (run_id text NOT NULL)' \
       -c "INSERT INTO rehearsal.marker VALUES ('$scratch')" &&
     echo "Marked $scratch"
   ```

   Go on only when it prints `Marked` and the name. The check compares the mark with `RESOLAY_REHEARSAL_RUN`. Without the same value it changes nothing and fails, and Resolay never creates this table itself.

2. Run the check with the new version in place of `X.Y.Z`:

   ```sh
   image=ghcr.io/resolay/resolay:X.Y.Z
   docker run --rm --network "container:$(docker compose ps --quiet db)" \
     --env DATABASE_URL="postgres://resolay@127.0.0.1:5432/${scratch:?}" \
     --env RESOLAY_REHEARSAL_RUN="${scratch:?}" \
     --entrypoint node "$image" dist/rehearsal/smoke.js write &&
     echo "The check passed"
   ```

   The container shares the network of `db`, where the Postgres image accepts local connections without a password. With another Postgres, use its address and a user that can read `rehearsal.marker`, and keep the name of the copy at the end.

3. Run the same block with `carried` in place of `write`, and with `image` set to this or another version that has the check. It finds the project and the task of the runs before, checks their values, changes them and reads them back. You can repeat both. After a stage that failed or was stopped, `carried` can fail because of what that stage left. Run `write` again before the next `carried`, or start with a new copy.

4. Delete the copy. Do this also after a failure, a failed restore included, and before you run step 1 again. Step 1 gives `scratch` a new name, and the old copy would stay with all the live data:

   ```sh
   docker compose exec -T db dropdb -U resolay "${scratch:?}" && scratch=
   ```

On a failure the check prints only the name of the step. It stops after 10 minutes. Its server runs with `RESOLAY_ROLE=api`, so it sends no webhook, chat message, push notification or email. A pass with the earlier version covers this basic work alone, and [going back with the image alone](#never-go-back-with-the-image-alone) stays unsupported.

## Password sign-in after 0.7.0

The upgrade signs nobody out. From 0.7.0, two requests that earlier versions accepted answer `409 sign-in-lockout`:

- `PATCH /api/v1/admin/auth-policy` with `passwordSignIn: false` while password sign-in is on and no active workspace owner has an identity at an enabled identity provider.
- `POST /api/v1/admin/identity-providers` with `passwordSignIn: false` while password sign-in is on and no active workspace owner has an identity at another enabled provider. Nobody has an identity at the new provider yet, so with the first provider this is always refused.

A script that adds its first provider and turns password sign-in off in one request now adds the provider, has an owner link their account, and then turns it off.

Turning password sign-in off now [ends sessions](../sign-in/password.md#turning-it-off), those from before the upgrade included. If it is already off when you upgrade, those sessions stay until they expire. Turning it on and off again ends them.

## Webhook requests after 0.8.0

Existing webhooks go on sending, and older ones keep their team filter. Before the upgrade, check the scripts that call `/api/v1/webhooks`:

- **Keys.** A personal API key without `read` or without `webhooks:manage` gets `403`. A key with both but without `admin` gets `404` for an older webhook or an agent's webhook, and the list leaves these out. Create a key with `read`, `webhooks:manage`, and `admin`. A team owner's key for the webhooks of their own teams needs only the first two.
- **Creating.** `POST /api/v1/webhooks` without `resource`, or with a team filter that is not empty, answers `400`. Send `resource: "team"` with `teamId`, once for each team, or `resource: "workspace"`. Version 0.7.0 takes these requests too. Version 0.6.0 or earlier ignores `resource` and creates a webhook for every team its owner reads, so change a script only after its server runs 0.7.0 or later.

[Webhooks](../webhooks.md#refused-requests) lists the requests and their answers.

## Go back to the earlier version

Downgrades are not supported. To go back, restore the backup from step 3. Everything written since that backup is lost.

1. Stop the server:

   ```sh
   docker compose stop resolay
   ```

2. Set the `image` of the `resolay` service back to the exact version from step 1. Do this before anything starts the server again. The new version would migrate the restored database at once.
3. [Restore](backup-and-restore.md#restore) the backup. Every step of the restore works with the server already stopped. Before its step that starts the server, pull the earlier image with `docker compose pull resolay`. That step then starts the earlier version, with `--no-build`.
4. Build the agents' side from the tag of the earlier version.

The restore rewinds more than the data. [What a restore rewinds](backup-and-restore.md#what-a-restore-rewinds) and [After a restore: clients](backup-and-restore.md#after-a-restore-clients) apply to a rollback as well.

### Never go back with the image alone

If you switch only the image back to 0.15.0, you can still restore a team and its projects within 30 days of deletion, but only the newer version finishes permanent removal when it runs again.

The backup goes back together with the image. Version 0.7.0 starts on a database that 0.8.0 has updated, and `/readyz` answers `200`, but demoting an owner, setup, or transferring break-glass to a non-owner fails, `GET /api/v1/events` and webhook deliveries fail on `pull_request.updated`, Inbox, email, and push fail on pull request notifications, and saving notification settings drops `pullRequests`. Earlier versions fail on additional changes too:

- **Connections that act as an agent.** Version 0.5.0 or earlier reads one as a connection of the admin who approved it, and can then connect the same client as that admin without showing the consent page.
- **Audit log.** On version 0.5.0 or earlier, a page of audit entries that holds a change of the audit log retention fails with `500`.
- **Who can create teams.** Version 0.6.0 or earlier lets everyone create teams, whatever is set, and drops the setting without an audit entry when it saves another workspace setting. A page of audit entries that holds a change of the setting fails with `500`.
- **Audit log retention.** Version 0.5.0 or earlier deletes audit entries, and the records of changes made through an app connection, after 90 days, whatever is set.
- **GitHub connection.** A page of audit entries that holds an entry about the [GitHub connection](audit-log.md#github-connection) fails with `500` on version 0.6.0 or earlier. On version 0.7.0 or earlier, `GET /api/v1/events` and a webhook delivery that meet a `pull_request.updated` event fail. The Inbox of a server, and the SDK, MCP server, and CLI, of version 0.7.0 or earlier do not know the new notification types either, so update them together with the server.
- **Workspace roles.** Version 0.6.0 or earlier treats every workspace admin as an owner, so an admin who is not an owner opens every private team and the owner-only settings. Version 0.7.0 keeps owners and other admins apart in what they may do, but its Members page shows both as Admin. Version 0.7.0 or earlier answers `200` to a `PATCH /api/v1/users/{id}` that carries only `workspaceRole` and changes nothing. It fails when it demotes an owner, runs setup, or transfers break-glass to a person who is not an owner, and an admin it creates is not an owner.
- **Webhooks and notifications.** Version 0.6.0 or earlier, on a database that a later version has updated, delivers no webhook. While any webhook is on, it sends no chat notification, email or push notification either. The same holds for a replica of such a version that keeps running during the upgrade.

If only the image went back, stop the server and restore the backup. If you must start it before that, delete the connections that act as an agent first. Their clients have to sign in again. This does not help with the audit log:

```sh
docker compose exec -T db psql -U resolay -d resolay \
  -c 'DELETE FROM oauth_grant WHERE agent_id IS NOT NULL'
```
