# Backup and restore

A backup of Resolay has two parts, and a restore needs both:

- **A dump of the database.** Everything Resolay stores is in Postgres.
- **`RESOLAY_SECRET_KEY`.** The key encrypts identity provider client secrets, webhook signing secrets, chat integration URLs, the Web Push private key, and each push subscription's endpoint and keys. Email unsubscribe links are derived from it.

Keep the key apart from the dumps, in your secret store. A dump without the key exposes none of the encrypted values. The Web Push key pair is in the database, so it needs no separate backup.

The commands on this page use the names of [`docker/compose.yaml`](https://github.com/Resolay/resolay/blob/main/docker/compose.yaml): the services `resolay` and `db`, the database user `resolay`, and the database `resolay`. Run them from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set as for `docker compose up`.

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
   docker compose exec -T db createdb -U resolay resolay_restore
   docker compose exec -T db pg_restore -U resolay --exit-on-error --single-transaction -d resolay_restore < "$dump"
   ```

   `pg_restore` stops at the first error and then leaves `resolay_restore` empty, and the working database is untouched. After a failure, remove the empty database that this step created with `docker compose exec -T db dropdb -U resolay resolay_restore`.

4. Check that the restored database has its tables:

   ```sh
   docker compose exec -T db psql -U resolay -d resolay_restore -c '\dt'
   ```

5. Close Resolay to everyone but you, and keep it closed until step 9. Stop the reverse proxy, or limit it to your own address. Check that the server's port is published on the loopback interface only, as [Put a reverse proxy with TLS in front](../install/reverse-proxy.md) describes. The first command works whether the server runs or not. Under `ports` of the `resolay` service it must show `host_ip: 127.0.0.1`. Then stop the server, and leave the database running:

   ```sh
   docker compose config
   docker compose stop resolay
   ```

6. Swap the databases in one transaction. The working database becomes `resolay_before_restore`, and the restored one becomes `resolay`. If either rename fails, neither happens:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
     -c 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
     -c 'ALTER DATABASE resolay_restore RENAME TO resolay'
   ```

   A rename fails while another session is connected to the database. Close any `psql` session that you left open, and run the command again.

7. Check the `image` of the `resolay` service in `compose.yaml`. The server migrates the database when it starts, so the image must be the version that wrote the dump, or a later one that you intend to run. Then start the server with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before, and with `RESOLAY_ROLE=api`. In that role the server answers requests and sends nothing: no webhook, chat message, push notification, or email goes out from the restored data.

   ```sh
   RESOLAY_ROLE=api docker compose up --detach
   curl http://localhost:3000/readyz
   docker compose port resolay 3000
   ```

   The last command must print `127.0.0.1:3000`.

8. Take away the access that the restore brought back, and remove the destinations that were removed after the backup. [Access that a restore brings back](#access-that-a-restore-brings-back) lists what to do.

9. Start the server in its normal role, then open Resolay again: start the reverse proxy, or remove its limit.

   ```sh
   docker compose up --detach
   ```

   From this start on, the server sends what is pending, to the webhooks and integrations as step 8 left them. That includes the events of step 8, and deliveries that were pending at the time of the backup, so a receiver can get an event a second time.

10. Sign in and confirm that the data is right. Keep `resolay_before_restore` for as long as you might want the earlier state back. When you are sure that you no longer need it, drop it:

    ```sh
    docker compose exec -T db dropdb -U resolay resolay_before_restore
    ```

To undo the restore before you drop `resolay_before_restore`, stop the server, swap the databases back in one transaction, and start the server:

```sh
docker compose stop resolay
docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
  -c 'ALTER DATABASE resolay RENAME TO resolay_restore' \
  -c 'ALTER DATABASE resolay_before_restore RENAME TO resolay'
docker compose up --detach
```

## Access that a restore brings back

The dump holds the access of the moment of the backup, and a restore makes all of it valid again. A session or token that was ended after the backup works again. An account that was deactivated after the backup is active again. A password, a role, an agent's client secret, a webhook's signing secret, and the URL of a webhook or chat integration go back to their earlier values. A new `RESOLAY_SECRET_KEY` does not end any session or token.

Resolay keeps no list of what changed after the backup, so you need your own record: who left, which credentials leaked, and what was rotated since the time in the dump's name. Resolay also has no command that ends every session or revokes every token at once. The actions below work on one person, agent, or integration at a time.

While Resolay is closed, use the `resolay-server admin` [commands](server-commands.md) through `docker compose exec resolay`, and the API on the host at `http://127.0.0.1:3000` with an admin's personal access token that has full access.

| After the backup                                                | Do this before you open Resolay again                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A person was deactivated                                        | Deactivate them again with `resolay-server admin deactivate --email E`, or `PATCH /api/v1/users/{id}` and `{ "deactivated": true }`. Both end their sessions and tokens.                                                                                      |
| A person lost the admin role                                    | Set the role again with `PATCH /api/v1/users/{id}` and `{ "role": "member" }`. It changes the workspace role only.                                                                                                                                            |
| A person or an agent lost the admin role of a project           | Set the project role again with `PUT /api/v1/projects/{key}/members/{actorId}` and `{ "role": "member" }`.                                                                                                                                                    |
| A person unlinked a single sign-on identity                     | The identity signs in again, and a password reset does not remove it. Only the person can unlink it, under **Security & access**. Until they do, keep the account deactivated, or the provider disabled under **Administration > Security**.                  |
| A person changed their password, signed out, or revoked a token | Run `resolay-server admin reset-password --email E`. It sets a new password, ends their sessions, and revokes their personal access tokens. No other admin action ends one person's sessions.                                                                 |
| An agent's secret was rotated, or one of its tokens revoked     | Rotate the secret with `POST /api/v1/agents/{id}/rotate-secret` from a signed-in session, or **Rotate secret** under **Administration > Applications**. It revokes every token of the agent.                                                                  |
| An agent was deactivated                                        | Deactivate it again with `PATCH /api/v1/agents/{id}` and `{ "deactivated": true }`.                                                                                                                                                                           |
| A webhook's secret was rotated, or its URL changed              | Set the URL again, rotate the secret with **Rotate secret**, and give the new secret to the receiver. Delete a webhook that was deleted.                                                                                                                      |
| A chat integration's URL changed, or it was removed             | Set the URL again with `PATCH /api/v1/chat-integrations/{id}`, or remove the integration with `DELETE`. An admin can do so for a project channel. A personal channel answers `404` to everyone but its owner, so its owner does it after Resolay opens again. |
| An invite was withdrawn                                         | Withdraw it again with `DELETE /api/v1/invites/{id}`.                                                                                                                                                                                                         |
| An identity provider or the password sign-in switch changed     | Set them again under **Administration > Security**.                                                                                                                                                                                                           |
| A person or an agent left a project                             | Remove them again with `DELETE /api/v1/projects/{key}/members/{actorId}`.                                                                                                                                                                                     |

The rotation of an agent's secret needs a signed-in session, and a browser session works only at `RESOLAY_PUBLIC_URL`. For that action, limit the reverse proxy to your own address instead of stopping it.

When you cannot tell whom a change concerned, treat every person and agent as concerned: reset each password and rotate each agent's secret.

## Keep the public URL

Keep `RESOLAY_PUBLIC_URL` the same. Another public URL changes the single sign-on redirect URI that each identity provider has registered, and browsers lose their push subscriptions.

## Restore without the key

With a new `RESOLAY_SECRET_KEY`, Resolay starts, but it cannot read any value that the lost key encrypted. Replace each one:

1. Sign in as an admin. Single sign-on fails until step 2, because the server cannot read the client secret of any identity provider. While password sign-in is off, print a [break-glass](../sign-in/break-glass.md) sign-in link and sign in with it.
2. Set the client secret of each identity provider again, with **Replace secret** under **Administration > Security**.
3. Set the URL of each chat integration again, with `PATCH /api/v1/chat-integrations/{id}` and `{ "url": "…" }`. Send only the URL. The request changes nothing else, so an integration that someone paused stays paused. Only its owner can change a personal channel, so each person sends the same request for their own.
4. Resume the chat integrations that the lost key stopped, one at a time. Each failed send counted against the integration, and after the fourth one Resolay disabled it with the `disabledReason` `failing`. `GET /api/v1/projects/{key}/chat-integrations` and `GET /api/v1/me/chat-integrations` show the reason of each one.
   - Leave an integration alone when its reason is `paused`. A person paused it on purpose.
   - Resume an integration whose reason is `failing` with `PATCH /api/v1/chat-integrations/{id}` and `{ "disabledReason": null }`, after you checked that it failed because of the key. Resuming drops the messages that queued up, and the integration posts again from the events that follow.
5. Rotate the signing secret of each webhook twice, with **Rotate secret** on the webhook's page under **Administration > API**, and give the second secret to its receiver. For 24 hours after a rotation, the previous secret also signs each delivery. After one rotation the previous secret is the one that the lost key encrypted, and every delivery fails. A rotation does not turn a webhook on or off.
6. Turn on again the webhooks that the lost key stopped, one at a time. The webhook's page says why a webhook is off. Use **Enabled** only when the page says that Resolay disabled the webhook after failures, and leave a webhook that an admin turned off as it is.
7. Replace the Web Push key pair. The command also deletes every push subscription:

   ```sh
   docker compose exec resolay resolay-server admin rotate-vapid-key
   ```

8. Ask each person to open Resolay again, so that their browser registers for push again.

Unsubscribe links in emails that were sent before the restore stop working. People turn notification emails off under **Settings > Notifications** instead.

## The Postgres volume

The `db` service keeps its data in the `pgdata` volume, mounted at `/var/lib/postgresql`. To move to a new Postgres major version, dump the database, start the new version on a new volume, and restore the dump there.
