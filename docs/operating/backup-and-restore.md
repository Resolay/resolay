# Backup and restore

Run the commands on this page from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set, as in [Run with Docker Compose](../../README.md#run-with-docker-compose).

## What belongs together

A backup is two things: the database dump and `RESOLAY_SECRET_KEY`. Keep the key apart from the dumps, in your secret store.

The key seals identity provider client secrets, webhook signing secrets, chat integration URLs, the VAPID private key, and push endpoints and keys. It also derives email unsubscribe tokens and push endpoint hashes. The VAPID keys live in the database, so they need no separate backup.

## Back up

```sh
docker compose exec -T db pg_dump -U resolay -Fc resolay > resolay-$(date +%F).dump
```

`-T` keeps the binary dump intact. Use the `db` container's `pg_dump`, which matches the server's major version. A `pg_dump` older than the server refuses to run.

## Restore

1. Stop Resolay and make sure the database is running:

   ```sh
   docker compose stop resolay
   docker compose up --detach --wait db
   ```

2. Drop and recreate the database, so that no table from a newer version survives beside the restored migration history. Then restore the dump:

   ```sh
   docker compose exec -T db dropdb -U resolay resolay
   docker compose exec -T db createdb -U resolay resolay
   docker compose exec -T db pg_restore -U resolay -d resolay < resolay-2026-12-19.dump
   ```

3. Start Resolay with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL`:

   ```sh
   docker compose up --detach
   ```

   Another public URL breaks the redirect URI that each identity provider has registered.

## Restore without the key

Restore as above with a new `RESOLAY_SECRET_KEY`. Resolay starts, and then:

- Re-enter each identity provider's client secret.
- Re-enter each chat integration's URL.
- Rotate each webhook's secret and give the new secret to its receiver. Deliveries to that webhook fail for 24 hours after the rotation, while the secret it replaced still signs beside the new one, and are retried after that.
- Replace the push key pair:

  ```sh
  docker compose exec resolay resolay-server admin rotate-vapid-key
  ```

  This deletes every push subscription. Each browser registers again the next time it opens Resolay.

## Upgrade

1. [Back up](#back-up) first.
2. Set the `resolay` image in `compose.yaml` to the new release, such as `ghcr.io/resolay/resolay:0.2`. Pin `X.Y` to take patches. `latest` moves to a new minor version without notice.
3. Pull the image and start it:

   ```sh
   docker compose pull resolay
   docker compose up --detach
   ```

   Migrations run at start under an advisory lock. The upgrade is done when `/readyz` answers `200`:

   ```sh
   curl http://localhost:3000/readyz
   ```

4. Update the agents' side in the same step. `@resolay/mcp`, `@resolay/sdk`, and `@resolay/cli` share the server's version. Move them, and any tool definitions taken from them, to the new version. Until these packages are published to npm, build them from the same release tag, at the root of a clone of the repository:

   ```sh
   git checkout v0.2.0
   pnpm install
   pnpm build
   ```

Downgrades are not supported. To go back, restore the backup you took before the upgrade into the old version.

## The Postgres volume

The `pgdata` volume is mounted at `/var/lib/postgresql`. The Postgres 18 image keeps its data in `18/docker` inside it. A Postgres major upgrade is a dump and restore into a new volume.
