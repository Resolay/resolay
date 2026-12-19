# Upgrade

An upgrade replaces the image. The server migrates the database when the new version starts.

1. Read the notes of each [release](https://github.com/Resolay/resolay/releases) between your version and the new one. A new minor version can carry a breaking change or a migration. [Stability and deprecation](../api.md#stability-and-deprecation) says what can change in the API.
2. [Back up](backup-and-restore.md#back-up) the database.
3. Set the new tag as the `image` of the `resolay` service in `docker/compose.yaml`, such as `ghcr.io/resolay/resolay:0.2`. A tag of the form `X.Y` follows the patches of that minor version. [RELEASING.md](https://github.com/Resolay/resolay/blob/main/RELEASING.md#images) lists the tags.
4. Pull the image and start it, from the `docker` directory:

   ```sh
   docker compose pull resolay
   docker compose up --detach
   ```

5. Check the result. `/readyz` answers `200` when every migration is applied, and the first line of the server's log names the new version:

   ```sh
   curl http://localhost:3000/readyz
   docker compose exec resolay resolay-server version
   ```

6. Update the agents' side in the same step. The SDK, the MCP server, and the CLI carry the server's version. They are not published to a package registry, so build them from the same release tag:

   ```sh
   git fetch --tags
   git checkout v0.2.0
   pnpm install
   pnpm build
   ```

The server applies pending migrations on start, under a Postgres advisory lock, so several replicas can start at once.

Downgrades are not supported. To go back, [restore](backup-and-restore.md#restore) the backup from before the upgrade and run the earlier image.
