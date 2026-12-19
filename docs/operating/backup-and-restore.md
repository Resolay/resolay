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
dump="$HOME/resolay-backups/resolay-$(date +%Y%m%dT%H%M%S).dump"
docker compose exec -T db pg_dump -U resolay -Fc resolay > "$dump.partial" && mv "$dump.partial" "$dump"
```

The name carries the time to the second, so a second backup never overwrites an earlier one. The dump gets its final name only when `pg_dump` succeeds, so a file that ends in `.dump` is complete. Delete a leftover `.partial` file.

`-T` keeps the binary stream intact. The command uses the `pg_dump` of the `db` container, which matches the server's major version. A `pg_dump` older than the Postgres server refuses to run.

To check that a dump is readable, list its contents:

```sh
docker compose exec -T db pg_restore --list < "$dump" > /dev/null && echo "readable"
```

## Restore

A restore replaces the database with the state of the dump. Everything written after that backup is lost.

The steps restore the dump into a second database first. The working database stays as it is until the restored one is complete, and it is kept under another name until you confirm the result.

1. Name the dump to restore:

   ```sh
   dump="$HOME/resolay-backups/resolay-20260131T020000.dump"
   ```

2. Restore the dump into a new database, `resolay_restore`. The server can keep running during this step:

   ```sh
   docker compose exec -T db createdb -U resolay resolay_restore
   docker compose exec -T db pg_restore -U resolay --exit-on-error --single-transaction -d resolay_restore < "$dump"
   ```

   `pg_restore` stops at the first error and then leaves `resolay_restore` empty. If it fails, remove the database with `docker compose exec -T db dropdb -U resolay resolay_restore`, and the working database is untouched.

3. Check that the restored database has its tables:

   ```sh
   docker compose exec -T db psql -U resolay -d resolay_restore -c '\dt'
   ```

4. Stop the server, and leave the database running:

   ```sh
   docker compose stop resolay
   ```

5. Swap the databases. The working database becomes `resolay_before_restore`, and the restored one becomes `resolay`:

   ```sh
   docker compose exec -T db psql -U resolay -d postgres -v ON_ERROR_STOP=1 \
     -c 'ALTER DATABASE resolay RENAME TO resolay_before_restore' \
     -c 'ALTER DATABASE resolay_restore RENAME TO resolay'
   ```

   If `resolay_before_restore` exists from an earlier restore, drop it first.

6. Check the `image` of the `resolay` service in `compose.yaml`. The server migrates the database when it starts, so the image must be the version that wrote the dump, or a later one that you intend to run. Then start the server with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before:

   ```sh
   docker compose up --detach
   curl http://localhost:3000/readyz
   ```

7. Sign in and confirm that the data is right. Then drop the previous database:

   ```sh
   docker compose exec -T db dropdb -U resolay resolay_before_restore
   ```

To undo the restore before step 7, stop the server, rename `resolay` to `resolay_restore` and `resolay_before_restore` to `resolay` with the command of step 5, and start the server.

Keep `RESOLAY_PUBLIC_URL` the same. Another public URL changes the single sign-on redirect URI that each identity provider has registered, and browsers lose their push subscriptions.

## Restore without the key

With a new `RESOLAY_SECRET_KEY`, Resolay starts, but it cannot read any value that the lost key encrypted. Replace each one:

1. Sign in as an admin. Single sign-on fails until step 2, because the server cannot read the client secret of any identity provider. While password sign-in is off, print a [break-glass](../sign-in/break-glass.md) sign-in link and sign in with it.
2. Set the client secret of each identity provider again, with **Replace secret** under **Administration > Security**.
3. Set the URL of each chat integration again, with `PATCH /api/v1/chat-integrations/{id}` and `{ "url": "…", "disabledReason": null }`. The `null` resumes an integration that Resolay disabled after failed sends. Only its owner can change a personal channel, so each person sends the same request for their own.
4. Rotate the signing secret of each webhook twice, with **Rotate secret** on the webhook's page under **Administration > API**, and give the second secret to its receiver. For 24 hours after a rotation, the previous secret also signs each delivery. After one rotation the previous secret is the one that the lost key encrypted, and every delivery fails. If Resolay disabled the webhook after failures, turn it on again with **Enabled**.
5. Replace the Web Push key pair. The command also deletes every push subscription:

   ```sh
   docker compose exec resolay resolay-server admin rotate-vapid-key
   ```

6. Ask each person to open Resolay again, so that their browser registers for push again.

Unsubscribe links in emails that were sent before the restore stop working. People turn notification emails off under **Settings > Notifications** instead.

## The Postgres volume

The `db` service keeps its data in the `pgdata` volume, mounted at `/var/lib/postgresql`. To move to a new Postgres major version, dump the database, start the new version on a new volume, and restore the dump there.
