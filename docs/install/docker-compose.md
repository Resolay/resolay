# Install with Docker Compose

Resolay ships as one image, `ghcr.io/resolay/resolay`, that runs beside Postgres 18. [`docker/compose.yaml`](https://github.com/Resolay/resolay/blob/main/docker/compose.yaml) runs both. You need Docker with the compose plugin and a checkout of the repository. Use Docker Engine 28.0.0 or later when a reverse proxy is in front: earlier releases let hosts on the same network segment reach a port that is published to `127.0.0.1`.

## Start the stack

Read these two points before you run the commands:

- The commands publish port 3000 on every interface of the host, without TLS. On a host that others can reach, write the override file of [Put a reverse proxy with TLS in front](reverse-proxy.md) before the first `docker compose up`.
- Keep both generated values. Every later `docker compose` command needs them in its environment. A restore also needs `RESOLAY_SECRET_KEY`, so keep the key in a secret store, separate from the database dumps. See [Backup and restore](../operating/backup-and-restore.md).

```sh
cd docker
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export RESOLAY_SECRET_KEY=$(openssl rand -base64 32)
docker compose up --detach
curl http://localhost:3000/readyz
```

The stack has two services:

- `resolay` is the server. It publishes port 3000.
- `db` is `postgres:18`, with the user `resolay`, the database `resolay`, and its data in the `pgdata` volume at `/var/lib/postgresql`.

Next, open the setup link that the server prints. [First run](first-run.md) describes it. To serve Resolay on your own host name with TLS, put a [reverse proxy](reverse-proxy.md) in front.

## Choose the image tag

`docker/compose.yaml` runs the `latest` image. Pin the newest release instead: take its version from the [releases page](https://github.com/Resolay/resolay/releases) and set the `image` of the `resolay` service to `ghcr.io/resolay/resolay:X.Y.Z`. Only the newest minor version gets security fixes, and [Upgrade](../operating/upgrade.md) describes the move to a later version. [RELEASING.md](https://github.com/Resolay/resolay/blob/main/RELEASING.md) lists the image tags and how versions change. The first line of the server's log names its version, and `resolay-server version` prints it.

## Variables the compose file passes

The compose file sets `DATABASE_URL` from `POSTGRES_PASSWORD`. It passes these variables from your shell, or from a `.env` file in the `docker` directory, to the server:

- `RESOLAY_PUBLIC_URL`, which is `http://localhost:3000` when unset
- `RESOLAY_SECRET_KEY`
- `RESOLAY_SETUP_TOKEN`
- `RESOLAY_EGRESS_ALLOW`
- `RESOLAY_TRUSTED_PROXIES`
- `RESOLAY_ROLE`
- `RESOLAY_SMTP_URL`
- `RESOLAY_EMAIL_FROM`
- `RESOLAY_OAUTH_CLIENT_REGISTRATION`

To set any other variable of the [configuration](configuration.md), such as `RESOLAY_MIGRATE`, add it to the `environment` of the `resolay` service. A `compose.override.yaml` file beside `compose.yaml` does so without changes to `compose.yaml`:

```yaml
services:
  resolay:
    environment:
      RESOLAY_MIGRATE: "off"
```

[Reverse proxy](reverse-proxy.md) explains which address to list in `RESOLAY_TRUSTED_PROXIES`.

## Database migrations and startup

The server applies pending database migrations on start, under a Postgres advisory lock, so several replicas can start at once. Set `RESOLAY_MIGRATE=off` to skip this and migrate separately.

Before it migrates or reads anything, the server waits for the database. It retries a connection that is refused, times out, cannot resolve or reach the host, or meets a Postgres that is starting up or out of connection slots. By default it makes 10 attempts 2 seconds apart, 18 seconds of waiting in all, and logs each failure with the host, port, and database name. It stops at once on a wrong password, a missing database, or a TLS error. When the attempts run out, the server exits with a non-zero status.

## Health endpoints

| Endpoint                   | Answers                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`             | `200` while the process is up.                                                                                                |
| `GET /readyz`              | `200` when the database answers and every migration is applied, otherwise `503` with a problem document that names the cause. |
| `GET /api/v1/openapi.json` | The OpenAPI 3.1 contract.                                                                                                     |

The compose file's health check calls `/readyz`.

## Requests from open pages

A visible tab of a signed-in person asks for changes with `GET /api/v1/events?changesOnly=true` every 5 seconds and for the unread count every 30 seconds. While nothing changes, that is 14 requests a minute for each visible tab, so 100 people with one visible tab each send about 23 requests a second. A change makes the tabs of the people who can read it load the lists and the task of their open page once, and once more if a load was under way or failed. A change to tasks loads only the team lists it can affect. If it leaves the priority, the team, the parent and the archived state of the tasks as they are, a team list of more than 200 tasks that is not sorted by update time loads only the changed tasks. A page also loads its lists once more about 5 seconds after it opened. Settings pages and hidden or offline tabs send neither request.
