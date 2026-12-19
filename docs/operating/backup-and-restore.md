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
partial=$(mktemp "$HOME/resolay-backups/resolay-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
docker compose exec -T db pg_dump -U resolay -Fc resolay > "$partial" && mv -n "$partial" "$partial.dump"
if [ ! -e "$partial" ]; then dump="$partial.dump"; echo "Backup complete: $dump"; else echo "Backup failed: $partial is incomplete"; fi
```

`mktemp` creates a new file whose name carries the UTC time and six random characters, so the dump never goes into an existing file. The file gets the `.dump` suffix only when `pg_dump` succeeds, and `mv -n` does not replace an existing file. A file that ends in `.dump` is therefore a complete dump. Delete a file without the suffix: it is the rest of a failed backup.

`-T` keeps the binary stream intact. The command uses the `pg_dump` of the `db` container, which matches the server's major version. A `pg_dump` older than the Postgres server refuses to run.

To check that a dump is readable, list its contents:

```sh
docker compose exec -T db pg_restore --list < "$dump" > /dev/null && echo "readable"
```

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

   The command must print `resolay` and nothing else. If it also prints `resolay_restore` or `resolay_before_restore`, an earlier restore did not finish, and one of them may hold the only copy of your data. Stop here. Find out what each database holds, and do not drop one. To continue and keep it, give it a name with the date, for example:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres \
     -c 'ALTER DATABASE resolay_before_restore RENAME TO resolay_before_restore_20260131'
   ```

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

5. Stop the server, and leave the database running:

   ```sh
   docker compose stop resolay
   ```

6. Swap the databases in one transaction. The working database becomes `resolay_before_restore`, and the restored one becomes `resolay`. If either rename fails, neither happens:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 --single-transaction \
     -c 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
     -c 'ALTER DATABASE resolay_restore RENAME TO resolay'
   ```

   A rename fails while another session is connected to the database. Close any `psql` session that you left open, and run the command again.

7. Check the `image` of the `resolay` service in `compose.yaml`. The server migrates the database when it starts, so the image must be the version that wrote the dump, or a later one that you intend to run. Then start the server with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before:

   ```sh
   docker compose up --detach
   curl http://localhost:3000/readyz
   ```

8. Sign in and confirm that the data is right. Keep `resolay_before_restore` for as long as you might want the earlier state back. When you are sure that you no longer need it, drop it:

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
