# Backup and restore

A backup of Resolay has two parts, and a restore needs both:

- **A dump of the database.** Everything Resolay stores is in Postgres.
- **`RESOLAY_SECRET_KEY`.** The key encrypts identity provider client secrets, webhook signing secrets, chat integration URLs, the Web Push private key, and each push subscription's endpoint and keys. Email unsubscribe links are derived from it.

Keep the key apart from the dumps, in your secret store. A dump without the key exposes none of the encrypted values. The Web Push key pair is in the database, so it needs no separate backup.

The commands on this page use the names of [`docker/compose.yaml`](https://github.com/Resolay/resolay/blob/main/docker/compose.yaml): the services `resolay` and `db`, the database user `resolay`, and the database `resolay`. Run them from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set as for `docker compose up`.

## Back up

```sh
docker compose exec -T db pg_dump -U resolay -Fc resolay > resolay-$(date +%F).dump
```

`-T` keeps the binary stream intact. The command uses the `pg_dump` of the `db` container, which matches the server's major version. A `pg_dump` older than the Postgres server refuses to run.

## Restore

1. Stop the server, and leave the database running:

   ```sh
   docker compose stop resolay
   ```

2. Drop the database and create it again, so that no table from another version stays beside the restored data:

   ```sh
   docker compose exec -T db dropdb -U resolay resolay
   docker compose exec -T db createdb -U resolay resolay
   ```

3. Restore the dump:

   ```sh
   docker compose exec -T db pg_restore -U resolay -d resolay < resolay-2026-01-31.dump
   ```

4. Start the server with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before:

   ```sh
   docker compose up --detach
   curl http://localhost:3000/readyz
   ```

Restore a dump into the version that wrote it, or into a later one. The server applies the migrations that the dump lacks when it starts.

Keep `RESOLAY_PUBLIC_URL` the same. Another public URL changes the single sign-on redirect URI that each identity provider has registered, and browsers lose their push subscriptions.

## Restore without the key

With a new `RESOLAY_SECRET_KEY`, Resolay starts, but it cannot read any value that the lost key encrypted. Replace each one:

1. Set the client secret of each identity provider again, with **Replace secret** under **Administration > Security**.
2. Set the URL of each chat integration again, with `PATCH /api/v1/chat-integrations/{id}` and `{ "url": "…", "disabledReason": null }`. The `null` resumes an integration that Resolay disabled after failed sends. Only its owner can change a personal channel, so each person sends the same request for their own.
3. Rotate the signing secret of each webhook twice, with **Rotate secret** on the webhook's page under **Administration > API**, and give the second secret to its receiver. For 24 hours after a rotation, the previous secret also signs each delivery. After one rotation the previous secret is the one that the lost key encrypted, and every delivery fails. If Resolay disabled the webhook after failures, turn it on again with **Enabled**.
4. Replace the Web Push key pair. The command also deletes every push subscription:

   ```sh
   docker compose exec resolay resolay-server admin rotate-vapid-key
   ```

5. Ask each person to open Resolay again, so that their browser registers for push again.

Unsubscribe links in emails that were sent before the restore stop working. People turn notification emails off under **Settings > Notifications** instead.

## The Postgres volume

The `db` service keeps its data in the `pgdata` volume, mounted at `/var/lib/postgresql`. To move to a new Postgres major version, dump the database, start the new version on a new volume, and restore the dump there.
