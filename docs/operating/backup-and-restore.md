# Backup and restore

A backup of Resolay has two parts, and a restore needs both:

- **A dump of the database.** Everything Resolay stores is in Postgres.
- **`RESOLAY_SECRET_KEY`.** The key encrypts identity provider client secrets, webhook signing secrets and custom header values, the GitHub App's private key and webhook secrets, chat integration URLs, the Web Push private key, and each push subscription's endpoint and keys. Email unsubscribe links are derived from it.

Keep the key apart from the dumps, in your secret store. A dump without the key exposes none of the encrypted values. The Web Push key pair is in the database, so it needs no separate backup.

The commands on this page use the names of [`docker/compose.yaml`](https://github.com/Resolay/resolay/blob/main/docker/compose.yaml): the services `resolay` and `db`, the database user `resolay`, and the database `resolay`. Run them from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set as for `docker compose up`.

## Deleted teams

A backup taken before you delete a team still contains it. Restoring that backup brings the team back. In the live database, Resolay keeps the team for 30 days and then removes its data in the background.

Once anyone has deleted a team, going back to a version before 0.14.0 requires a compatible backup from before the first deletion. Earlier versions cannot read the deletion events and audit entries. Restoring the team in Resolay leaves those entries in place.

## Back up

A dump holds every task, comment, and email address. Keep dumps outside the checkout, in a directory that only you can read. `umask 077` makes the directory and the files private to your user.

```sh
umask 077
mkdir -p "$HOME/resolay-backups"
dump=""
if partial=$(mktemp "$HOME/resolay-backups/resolay-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX") &&
  docker compose exec -T db pg_dump -U resolay -Fc resolay > "$partial" &&
  [ -s "$partial" ] &&
  mv -n "$partial" "$partial.dump" &&
  [ ! -e "$partial" ] &&
  [ -s "$partial.dump" ]; then
  dump="$partial.dump"
  echo "Backup complete: $dump"
else
  echo "Backup FAILED. No new .dump file was written." >&2
fi
```

The block prints `Backup complete` only when every step succeeded and the `.dump` file exists and is not empty. After any failure it prints `Backup FAILED` and leaves `dump` empty.

`mktemp` creates a new file whose name carries the UTC time and six random characters, so the dump never goes into an existing file. The file gets the `.dump` suffix only when `pg_dump` succeeds, and `mv -n` does not replace an existing file. A file that ends in `.dump` is therefore a complete dump. Delete a file without the suffix: it is the rest of a failed backup.

`-T` keeps the binary stream intact. The command uses the `pg_dump` of the `db` container, which matches the server's major version. A `pg_dump` older than the Postgres server refuses to run.

## Test a dump

A quick check reads the dump's table of contents. It proves that the file is a dump and that its list is readable, not that every table restores:

```sh
docker compose exec -T db pg_restore --list < "$dump" > /dev/null && echo "The table of contents is readable"
```

The full test is a restore into a scratch database. Run it before an upgrade, and from time to time on a recent dump. The server can keep running:

```sh
scratch="restore_test_$(date -u +%Y%m%d_%H%M%S)_$$"
if docker compose exec -T db createdb -U resolay "$scratch"; then
  if docker compose exec -T db pg_restore -U resolay --exit-on-error --single-transaction -d "$scratch" < "$dump"; then
    echo "The dump restores"
  else
    echo "The dump does NOT restore" >&2
  fi
  docker compose exec -T db dropdb -U resolay "$scratch"
else
  echo "Could not create $scratch. Nothing was dropped." >&2
fi
```

The block drops only the database that it created itself. When `createdb` fails, for example because the name exists, it drops nothing. The dump is good only when the block prints `The dump restores`.

## Restore

A restore replaces the database with the state of the dump. Everything written after that backup is lost.

The steps restore the dump into a second database first. The working database stays as it is until the restored one is complete, and it is kept under another name until you confirm the result. No step deletes a database that holds your data until the last one.

1. Name the dump to restore:

   ```sh
   dump="$HOME/resolay-backups/resolay-20260131T020000Z-a1B2c3.dump"
   ```

2. List the databases whose names start with `resolay`:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres -At \
     -c "SELECT datname FROM pg_database WHERE datname LIKE 'resolay%' ORDER BY 1"
   ```

   The command must print `resolay` and nothing else. If it also prints `resolay_restore` or `resolay_before_restore`, an earlier restore did not finish, and one of them may hold the only copy of your data. Stop here. Find out what each database holds, and do not drop one. To continue and keep it, give it a name that starts with `kept_` and carries the date, for example:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres \
     -c 'ALTER DATABASE resolay_before_restore RENAME TO kept_20260131_resolay_before_restore'
   ```

   The new name no longer starts with `resolay`, so the list then prints `resolay` alone.

3. Restore the dump into a new database, `resolay_restore`. The server can keep running during this step:

   ```sh
   if docker compose exec -T db createdb -U resolay resolay_restore; then
     if docker compose exec -T db pg_restore -U resolay --exit-on-error --single-transaction -d resolay_restore < "$dump"; then
       echo "Restored into resolay_restore"
     else
       echo "The restore FAILED. Dropping the empty resolay_restore that this step created." >&2
       docker compose exec -T db dropdb -U resolay resolay_restore
     fi
   else
     echo "Could not create resolay_restore. Nothing was restored or dropped." >&2
   fi
   ```

   Go on only when the block prints `Restored into resolay_restore`. `pg_restore` stops at the first error and then leaves `resolay_restore` empty, and the block drops that database only when it created it itself. The working database is untouched either way.

4. Check that the restored database has its tables:

   ```sh
   docker compose exec -T db psql -U resolay -d resolay_restore -c '\dt'
   ```

5. Close Resolay to everyone but you, and keep it closed until step 9. Stop the reverse proxy, or limit it to your own address. Check that the server's port is published on the loopback interface only, as [Put a reverse proxy with TLS in front](../install/reverse-proxy.md) describes. The first command works whether the server runs or not, and prints only the port bindings of the `resolay` service. Each line that starts with `-` begins one binding. Every binding must have `host_ip: 127.0.0.1`, and one of them `published: "3000"`. By default, Docker publishes a binding without `host_ip` on every interface, and it chooses the host port of a binding without `published`. Then stop the server, and leave the database running. If a separate service runs the worker, name it in the `stop` command too:

   ```sh
   docker compose config | sed -n '/^  resolay:$/,/^  [^ ]/p' | sed -n '/^    ports:$/,/^    [^ ]/p' | grep '^      '
   docker compose stop resolay
   ```

6. Swap the databases in one transaction. The working database becomes `resolay_before_restore`, and the restored one becomes `resolay`. If either rename fails, neither happens:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
     -c 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
     -c 'ALTER DATABASE resolay_restore RENAME TO resolay'
   ```

   A rename fails while another session is connected to the database. Close any `psql` session that you left open, and run the command again.

7. Check the version that will run. The server migrates the database when it starts, so the image must be the version that wrote the dump, or a later one that you intend to run. The first command prints the image, and the second the version of your local copy of it. Put the printed image in place of `ghcr.io/resolay/resolay:X.Y.Z`:

   ```sh
   docker compose config | sed -n '/^  resolay:$/,/^  [^ ]/p' | grep -E '^    (image|pull_policy):'
   docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' ghcr.io/resolay/resolay:X.Y.Z
   ```

   If the local copy is missing or has another version, fetch the image with `docker pull` and its name, and check again. With `pull_policy: never`, `docker compose pull` fetches nothing and still succeeds.

   Then start the server with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before, and with `RESOLAY_ROLE=api`. In that role the server answers requests and sends nothing: no webhook, chat message, push notification, or email goes out from the restored data.

   First check the role that Compose will use for the `resolay` service. A `RESOLAY_ROLE` written into `compose.override.yaml` wins over the shell:

   ```sh
   RESOLAY_ROLE=api docker compose config | sed -n '/^  resolay:$/,/^  [^ ]/p' | grep '^      RESOLAY_ROLE:'
   ```

   It must print `RESOLAY_ROLE: api`. If it does not, change it in the file that sets it, for the time of the restore. Then start the `resolay` service alone, which also starts `db`. Leave every other service that you added stopped:

   ```sh
   RESOLAY_ROLE=api docker compose up --detach --no-build resolay
   curl http://localhost:3000/readyz
   docker compose exec resolay printenv RESOLAY_ROLE
   docker compose port resolay 3000
   ```

   After Compose has started, retry the readiness command until `/readyz` answers HTTP 200 with the exact JSON body `{"status":"ready"}`. It answers HTTP 503 while the database is unavailable or migrations are pending. Do not go on until it is ready; if it never becomes ready, read `docker compose logs resolay`.

   The last two commands must print `api` and `127.0.0.1:3000`. `--no-build` makes Compose run the image that `compose.yaml` names and never build one from the checkout.

   Then mark the database as restored, so that the server refuses planning changes that were prepared before the restore:

   ```sh
   docker compose exec resolay resolay-server admin mark-restored
   ```

   Skip this command when the version you run answers with a usage text that does not list it.

8. Redo what was done after the backup, as [What a restore rewinds](#what-a-restore-rewinds) describes. Do not go on before this is finished, for personal chat channels too.

9. Start the server in its normal role, then open Resolay again: start the reverse proxy, or remove its limit. If you changed a `RESOLAY_ROLE` in a file for step 7, change it back first. Check the role before and after the start:

   ```sh
   docker compose config | sed -n '/^  resolay:$/,/^  [^ ]/p' | grep '^      RESOLAY_ROLE:'
   docker compose up --detach --no-build
   docker compose exec resolay printenv RESOLAY_ROLE
   ```

   Both checks must show your usual role. When you set none, the first prints `null`, `""`, or no line, the second prints nothing or an empty line, and the server runs as `all`. The role `api` is right only when a separate service runs the worker. Then repeat both checks with the name of that service in place of `resolay`: they must show `worker`.

   From this start on, the server sends what is pending, to the webhooks and integrations as step 8 left them. That includes the events of step 8, and deliveries that were pending at the time of the backup, so a receiver can get an event a second time.

10. Sign in and confirm that the data is right. Keep `resolay_before_restore` for as long as you might want the earlier state back. When you are sure that you no longer need it, drop it:

    ```sh
    docker compose exec -T db dropdb -U resolay resolay_before_restore
    ```

### Undo a restore

Before you drop `resolay_before_restore`, you can go back to it. An undo is a second restore: it rewinds what happened since step 9, so it needs the same care. Do steps 5, 7, 8, and 9 again, with this swap in place of step 6:

```sh
docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
  -c 'ALTER DATABASE resolay RENAME TO resolay_restore' \
  -c 'ALTER DATABASE resolay_before_restore RENAME TO resolay'
```

## What a restore rewinds

A restore puts the whole database back to the moment of the backup. That includes who has access, where Resolay sends, what is queued for sending, and every counter. A session or token that was ended after the backup works again, and a new `RESOLAY_SECRET_KEY` ends none of them.

Resolay has no restore mode. It keeps no list of what changed after the backup, it undoes nothing for you, and it has no command that ends every session or revokes every token at once. Treat everything that was done after the backup as not done, and do again what matters. You need your own record for that: who left, which credentials leaked, and what was rotated since the time in the dump's name.

One rule makes this safe. Until you have finished, Resolay stays closed and sends nothing: the server runs in the `api` role of step 7, and the reverse proxy is stopped or limited. Do not start the normal role or a separate worker earlier. Some changes only the person concerned can make, such as their personal chat channel. Let that person in through the limited proxy while the server is still in the `api` role.

While Resolay is closed, use the `resolay-server admin` [commands](server-commands.md) through `docker compose exec resolay`, and the API on the host at `http://127.0.0.1:3000` with a workspace owner's personal access token that has full access.

The table lists the kinds of change that are known to matter. It is not complete.

| After the backup                                                                    | Do this before you start the normal role                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A person was deactivated                                                            | Deactivate them again with `resolay-server admin deactivate --email E`, or `PATCH /api/v1/users/{id}` and `{ "deactivated": true }`. Both end their sessions, tokens, and the app connections they approved.                                                                                                                                                                                                                           |
| A workspace role or a project role changed                                          | Set the workspace role with `PATCH /api/v1/users/{id}` and `{ "workspaceRole": "member" }`, or `"admin"` for a former owner, and a project role with `PUT /api/v1/projects/{key}/members/{actorId}` and `{ "role": "member" }`. They are separate. Taking the workspace owner or admin role also ends the app connections that the person approved for an agent.                                                                       |
| The break-glass admin was transferred                                               | Transfer it again with `resolay-server admin transfer-break-glass --to E`. Do this first when the former holder must also lose the admin role, because the API refuses to change the break-glass admin.                                                                                                                                                                                                                                |
| A person changed their password, signed out, or revoked a token                     | Run `resolay-server admin reset-password --email E`. It sets a new password, ends their sessions and the app connections they approved, and revokes their personal access tokens. A deactivated account stays deactivated.                                                                                                                                                                                                             |
| A person unlinked a single sign-on identity                                         | The identity signs in again, and a password reset does not remove it. Only the person can unlink it, under **Security & access**. An unlink alone is not enough: while the provider still sends the member's trusted email, the next sign-in links the identity again. Keep the account deactivated, or the provider disabled under **Settings > Administration > Security**, until the provider itself no longer lets that person in. |
| An invite was withdrawn or accepted                                                 | The invite is pending again, with its first role, and an account that was created from it is gone. Withdraw the invite with `DELETE /api/v1/invites/{id}`, and invite the person again if they should join.                                                                                                                                                                                                                            |
| A person or an agent left a project                                                 | Remove them again with `DELETE /api/v1/projects/{key}/members/{actorId}`. After that, a delivery that was queued for their webhook or personal chat channel at the backup is not sent when its event is one that they can no longer read. Queued deliveries of events that they can still read are sent.                                                                                                                               |
| An agent's secret was rotated, one of its tokens was revoked, or it was deactivated | Rotate the secret with `POST /api/v1/agents/{id}/rotate-secret` from a signed-in session, or **Rotate secret** under **Settings > Administration > Agents**. It revokes every token the agent got with its secret, and leaves its app connections. Deactivate with `PATCH /api/v1/agents/{id}` and `{ "deactivated": true }`, which also ends its app connections.                                                                     |
| An app connection that acts as an agent was revoked                                 | Revoke it again on the agent's page under **Settings > Administration > Agents**, from a signed-in session. The page names the person who approved each connection.                                                                                                                                                                                                                                                                    |
| A webhook's secret was rotated, its URL or headers changed, or it was deleted       | Set the URL and its custom headers again, or delete the webhook. Rotate the secret twice with **Rotate secret**, and give the second secret to the receiver. After one rotation the restored secret still signs deliveries for 24 hours as the previous secret.                                                                                                                                                                        |
| A chat integration's URL changed, or it was removed                                 | Set the URL again with `PATCH /api/v1/chat-integrations/{id}`, or remove the integration with `DELETE`. An admin can do so for a project channel. A personal channel answers `404` to everyone but its owner, so its owner does it.                                                                                                                                                                                                    |
| A person removed a device from push notifications                                   | The device gets notifications again. The person removes it with **Remove** under **Settings > Notifications**. `resolay-server admin rotate-vapid-key` deletes the push subscriptions of everyone.                                                                                                                                                                                                                                     |
| An identity provider or the password sign-in switch changed                         | Set them again under **Settings > Administration > Security**.                                                                                                                                                                                                                                                                                                                                                                         |

The rotation of an agent's secret and the revocation of its app connections need a signed-in session, and a browser session works only at `RESOLAY_PUBLIC_URL`. For those actions, limit the reverse proxy to your own address instead of stopping it.

When you cannot tell whom a change concerned, treat every person and agent as concerned: reset each password, which also ends the app connections that person approved, and rotate each agent's secret.

## After a restore: clients

The counters go back too, so tell the people who run agents and integrations:

- **Event cursors.** The `seq` of the event log goes back to its value at the backup, and new events use the numbers after it again. A polling agent whose stored cursor is higher gets an empty answer from `GET /api/v1/events?after=<seq>` and misses those events. Reset its cursor to the last `seq` it handled before the backup, or to `0`. When that range is pruned, the answer is `410` with `oldestSeq`, and the agent continues from `oldestSeq - 1`. An `oldestSeq` of `null` means that no event is kept, so there is nothing to read yet. The agent asks again later, and continues from `oldestSeq - 1` once the answer carries a number.
- **Webhook receivers.** A receiver that follows `resolay-event-seq` and `resolay-prev-seq` sees numbers that it has seen before, for different events. Reset what it remembers in the same way.
- **Task identifiers.** A project's task numbers go back. A task created after the backup is gone, and a new task can get its identifier, so a link or a note from that time can point to another task.

## Keep the public URL

Keep `RESOLAY_PUBLIC_URL` the same. Another public URL changes the single sign-on redirect URI that each identity provider has registered, and browsers lose their push subscriptions.

## Restore without the key

With a new `RESOLAY_SECRET_KEY`, Resolay starts, but it cannot read any value that the lost key encrypted. Replace each one:

1. Sign in as a workspace owner. Single sign-on fails until step 2, because the server cannot read the client secret of any identity provider. While password sign-in is off, print a [break-glass](../sign-in/break-glass.md) sign-in link for a workspace owner and sign in with it.
2. Set the client secret of each identity provider again, with **Replace secret** under **Settings > Administration > Security**.
3. If the server is connected to a GitHub App, replace its [private key](../integrations/github.md#replace-the-private-key) first and then choose **New secret** to replace its [webhook secret](../integrations/github.md#replace-the-webhook-secret), under **Settings > Administration > GitHub**.
4. Set the URL of each chat integration again, with `PATCH /api/v1/chat-integrations/{id}` and `{ "url": "…" }`. Send only the URL. The request changes nothing else, so an integration that someone paused stays paused. Only its owner can change a personal channel, so each person sends the same request for their own.
5. Resume the chat integrations that the lost key stopped, one at a time. Each failed send counted against the integration, and after the fourth one Resolay disabled it with the `disabledReason` `failing`. `GET /api/v1/projects/{key}/chat-integrations` and `GET /api/v1/me/chat-integrations` show the reason of each one.
   - Leave an integration alone when its reason is `paused`. A person paused it on purpose.
   - Resume an integration whose reason is `failing` with `PATCH /api/v1/chat-integrations/{id}` and `{ "disabledReason": null }`, after you checked that it failed because of the key. Resuming drops the messages that queued up, and the integration posts again from the events that follow.
6. Enter again the [custom headers](../webhooks.md#custom-headers) of each webhook that has them. Until then its deliveries fail. Rotate the signing secret of each webhook once with **Rotate secret** on the webhook's page under **Settings > Administration > Webhooks**, and give the new secret to its receiver. The rotation discards the secret that the lost key encrypted, so deliveries use only the new secret. A rotation does not turn a webhook on or off.
7. Turn on again the webhooks that the lost key stopped, one at a time. The webhook's page says why a webhook is off. Use **Enabled** only when the page says that Resolay disabled the webhook after failures, and leave a webhook that an admin turned off as it is.
8. Replace the Web Push key pair. The command also deletes every push subscription:

   ```sh
   docker compose exec resolay resolay-server admin rotate-vapid-key
   ```

9. Ask each person to open Resolay again, so that their browser registers for push again.

Unsubscribe links in emails that were sent before the restore stop working. People turn notification emails off under **Settings > Notifications** instead.

## The Postgres volume

The `db` service keeps its data in the `pgdata` volume, mounted at `/var/lib/postgresql`. To move to a new Postgres major version, dump the database, start the new version on a new volume, and restore the dump there.
