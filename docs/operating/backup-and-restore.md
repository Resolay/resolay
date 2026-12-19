# Backup and restore

Run the commands on this page from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set, as in [Run with Docker Compose](../../README.md#run-with-docker-compose).

## What belongs together

A backup is two things: the database dump and `RESOLAY_SECRET_KEY`. Keep the key apart from the dumps, in your secret store.

The key seals identity provider client secrets, webhook signing secrets, chat integration URLs, the VAPID private key, and push endpoints and keys. It also derives email unsubscribe tokens and push endpoint hashes. The VAPID keys live in the database, so they need no separate backup.

## Back up

A dump holds every task, every password hash, and every sealed secret. Keep dumps in a directory outside the repository that only you can read:

```sh
backups=$HOME/resolay-backups
mkdir -p "$backups"
chmod 700 "$backups"
```

Write each dump to a temporary file of its own, and give it its final name only after `pg_dump` succeeds. `mktemp` creates a file that only you can read, under a name that no other backup uses, and `ln` refuses to replace an existing dump:

```sh
partial=$(mktemp "$backups/resolay-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
dump=$partial.dump
docker compose exec -T db pg_dump -U resolay -Fc resolay > "$partial" && ln "$partial" "$dump" && rm "$partial"
```

A file whose name does not end in `.dump` is a failed dump. Delete it and run the backup again.

`-T` keeps the binary dump intact. Use the `db` container's `pg_dump`, which matches the server's major version. A `pg_dump` older than the server refuses to run.

Check that the dump lists its contents. The message appears only when `pg_restore` read the whole table of contents:

```sh
docker compose exec -T db pg_restore --list < "$dump" > /dev/null && echo "The dump lists its contents."
```

A listing reads the table of contents, not the data. Steps 1 to 3 of [Restore](#restore) are a test restore: they load the dump into a database of its own and leave the one in use alone.

## Restore

Restore into a new database beside the one in use, check it, and only then switch. Stop at the first command that fails or does not print its last line. Every step names only databases that this restore created, under names that carry its time, so it never drops or renames a database from an earlier attempt.

1. Make sure the database server is running. Set `dump` to the file to restore, and choose the names for this restore once, in one shell:

   ```sh
   docker compose up --detach --wait db
   dump=$HOME/resolay-backups/resolay-20261219T120000Z-Ab3dE9.dump
   stamp=$(date -u +%Y%m%d%H%M%S)
   restored=resolay_restore_$stamp
   previous=resolay_before_restore_$stamp
   ```

2. Restore the dump into a new database, in one transaction. `createdb` fails when the name exists, and then nothing else runs:

   ```sh
   docker compose exec -T db createdb -U resolay "$restored" &&
     docker compose exec -T db pg_restore --exit-on-error --single-transaction -U resolay -d "$restored" < "$dump" &&
     echo "Restored into $restored."
   ```

   If `pg_restore` fails, nothing was restored and the database in use is untouched. Fix the cause and start again from step 1, which chooses new names.

3. Check the restored copy with a second server on port 3001 of the loopback interface, which only this host reaches. The copy holds every account and token as of the backup, so do not publish it on another interface. `RESOLAY_ROLE=api` serves the API without sending webhooks, chat posts, email, or push from the copy. Use the `RESOLAY_SECRET_KEY` and the Resolay version that you will run after the restore, because this server migrates the copy. `--env DATABASE_URL` without a value takes the variable from the environment, which keeps the password out of the command line:

   ```sh
   DATABASE_URL="postgres://resolay:$POSTGRES_PASSWORD@db:5432/$restored" \
     docker compose run --detach --name "resolay-restore-check-$stamp" --publish 127.0.0.1:3001:3000 \
     --env DATABASE_URL --env RESOLAY_ROLE=api resolay &&
     for attempt in $(seq 1 60); do
       [ "$(docker inspect --format '{{.State.Running}}' "resolay-restore-check-$stamp")" = true ] || break
       if curl --silent --fail --max-time 5 http://127.0.0.1:3001/readyz; then ready=$stamp; break; fi
       sleep 2
     done
   [ "$ready" = "$stamp" ] &&
     [ "$(docker inspect --format '{{.State.Running}}' "resolay-restore-check-$stamp")" = true ] &&
     docker compose exec -T db psql --set ON_ERROR_STOP=1 -U resolay -d "$restored" \
       --command 'SELECT count(*) AS users FROM app_user' \
       --command 'SELECT count(*) AS tasks, max(updated_at) AS last_change FROM task' &&
     echo "The restored copy is ready. Compare the counts before you go on."
   ```

   The loop starts only when the verification server was created, and it asks only while that container runs, so another server on port 3001 cannot answer for it.

   Go on only when the last line was printed and the counts and the last change match what you expect from the time of the backup. When the server is not ready within two minutes, read `docker logs "resolay-restore-check-$stamp"` and do not switch.

   When you have the answer, remove the verification server:

   ```sh
   docker rm --force "resolay-restore-check-$stamp"
   ```

4. Switch to the restored database. The database that was in use is kept under the name in `previous`. Both renames happen, or neither:

   ```sh
   docker compose stop resolay &&
     docker compose exec -T db psql --set ON_ERROR_STOP=1 --single-transaction -U resolay -d postgres \
       --command "ALTER DATABASE resolay RENAME TO $previous" \
       --command "ALTER DATABASE $restored RENAME TO resolay" &&
     docker compose up --detach --wait &&
     curl --fail http://localhost:3000/readyz
   ```

   When a rename fails, the database in use is unchanged. Start Resolay again with `docker compose up --detach` and find the cause before you retry.

   Start Resolay with the same `RESOLAY_SECRET_KEY` and the same `RESOLAY_PUBLIC_URL` as before. Another public URL breaks the redirect URI that each identity provider has registered.

5. Sign in and open a project and a task. To go back instead, swap the two names again:

   ```sh
   docker compose stop resolay &&
     docker compose exec -T db psql --set ON_ERROR_STOP=1 --single-transaction -U resolay -d postgres \
       --command "ALTER DATABASE resolay RENAME TO $restored" \
       --command "ALTER DATABASE $previous RENAME TO resolay" &&
     docker compose up --detach --wait
   ```

6. When the restored database has proven right, remove the old one. First list the databases and confirm that the name in `previous` is there, with the size you expect of the database you replaced:

   ```sh
   echo "$previous"
   docker compose exec -T db psql --set ON_ERROR_STOP=1 -U resolay -d postgres \
     --command "SELECT datname, pg_size_pretty(pg_database_size(datname)) AS size FROM pg_database WHERE datname LIKE 'resolay%' ORDER BY datname"
   ```

   Then drop exactly that database. The command refuses to run when `previous` is not set in this shell:

   ```sh
   docker compose exec -T db dropdb -U resolay "${previous:?Set previous to the name that step 1 chose for this restore.}"
   ```

   A database left by a restore that failed in step 2 is listed too, as `resolay_restore_` and a time. Drop it the same way, by its full name, once you have confirmed in the list that it is not the one in use.

On a new host the steps are the same. The empty database that the first start created is kept under the name in `previous`.

## Restore without the key

Restore as above with a new `RESOLAY_SECRET_KEY`. Resolay starts, and what the old key sealed no longer opens. Then:

- **Sign in.** Single sign-on fails until each identity provider's client secret is entered again. An admin with a password signs in with it while password sign-in is on. Otherwise print a one-time sign-in link for an admin, as in [Break-glass](../../README.md#break-glass):

  ```sh
  docker compose exec resolay resolay-server admin break-glass --email you@example.com
  ```

- **Identity providers.** Re-enter each identity provider's client secret under **Settings > Security**.
- **Webhooks.** Rotate each webhook's secret twice in a row, and give the second secret to its receiver. After one rotation the lost secret still signs beside the new one for 24 hours, and every delivery fails while it cannot be opened. The second rotation replaces it.
- **Chat integrations.** Re-enter each chat integration's URL. A project's integration is re-entered by someone who manages the project. A personal integration can only be re-entered by the person who owns it, so ask each person to re-enter theirs.
- **Receivers that the server turned off.** A webhook or chat integration whose deliveries kept failing gets the `disabledReason` `failing`. After its secret or URL is entered again, set `disabledReason` to `null` to resume it. A webhook then continues from where it stopped. To send events again that failed for good, call `POST /api/v1/webhooks/{id}/replay` with `fromSeq`, and `toSeq` to end the range. A chat integration posts only events from then on.
- **Push.** Replace the push key pair:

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

Downgrades are not supported. To go back, set the image to the old release and [restore](#restore) the backup you took before the upgrade.

## The Postgres volume

The `pgdata` volume is mounted at `/var/lib/postgresql`. The Postgres 18 image keeps its data in `18/docker` inside it. A Postgres major upgrade is a dump and restore into a new volume.
