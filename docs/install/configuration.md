# Configuration

The server reads its configuration from environment variables when it starts. It refuses to start, and names the variable, when a required one is missing or a value does not parse. [Install with Docker Compose](docker-compose.md#variables-the-compose-file-passes) lists the variables that the compose file passes.

| Variable                                | Required | Default | Meaning                                                                                                                                                                                                                                   |
| --------------------------------------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                          | yes      |         | Postgres 18 connection string, `postgres://` or `postgresql://`.                                                                                                                                                                          |
| `RESOLAY_PUBLIC_URL`                    | yes      |         | External base URL, `http` or `https`. Used for links and for the `Origin` check on cookie requests. Session cookies are `Secure` when it is `https`.                                                                                      |
| `RESOLAY_SECRET_KEY`                    | yes      |         | 32 bytes in base64, for example from `openssl rand -base64 32`. See [The secret key](#the-secret-key).                                                                                                                                    |
| `RESOLAY_SETUP_TOKEN`                   | no       |         | Fixed setup token, at least 16 characters. See [First run](first-run.md).                                                                                                                                                                 |
| `RESOLAY_TRUSTED_PROXIES`               | no       |         | Comma-separated IPs or CIDRs of your reverse proxies. See [Trusted proxies](#trusted-proxies).                                                                                                                                            |
| `RESOLAY_ROLE`                          | no       | `all`   | `all` runs the API and the dispatcher that sends webhooks, chat notifications, email, and push. `api` or `worker` runs one of them, to split processes.                                                                                   |
| `RESOLAY_EGRESS_ALLOW`                  | no       |         | Allowlist for deliveries and server-side identity provider requests. List private or loopback issuers and endpoints Resolay contacts during discovery and sign-in. See the [outbound address rule](../webhooks.md#outbound-address-rule). |
| `RESOLAY_MIGRATE`                       | no       | `on`    | `on` applies pending database migrations at start. `off` skips them.                                                                                                                                                                      |
| `RESOLAY_DATABASE_CONNECT_ATTEMPTS`     | no       | `10`    | Connection attempts at start, 1 to 100. `1` turns the retry off.                                                                                                                                                                          |
| `RESOLAY_DATABASE_CONNECT_WAIT_SECONDS` | no       | `2`     | Seconds between attempts, 0 to 60.                                                                                                                                                                                                        |
| `RESOLAY_SMTP_URL`                      | no       |         | SMTP server for email notifications. See [Email](#email).                                                                                                                                                                                 |
| `RESOLAY_EMAIL_FROM`                    | no       |         | The `From` of notification emails. See [Email](#email).                                                                                                                                                                                   |
| `RESOLAY_OAUTH_CLIENT_REGISTRATION`     | no       | `off`   | `on` serves `POST /oauth/register`, where MCP clients register for [OAuth sign-in](../mcp.md#registration). Registration takes no credential, so anyone who can reach the server can add a client. With `off` the route answers `404`.    |
| `PORT`                                  | no       | `3000`  | HTTP port.                                                                                                                                                                                                                                |

## The secret key

`RESOLAY_SECRET_KEY` encrypts webhook signing secrets, chat integration URLs, identity provider client secrets, the Web Push key, and each push subscription. Losing it means rotating all of them. Keep it outside the database backup. [Backup and restore](../operating/backup-and-restore.md) lists what the key protects and describes a restore without the key.

## Trusted proxies

From the peers in `RESOLAY_TRUSTED_PROXIES` only, the server takes the client address from `X-Forwarded-For`, which every failure limit, the [rate limit](../api.md#rate-limits) for requests without credentials, and the audit log use. These limits count an IPv6 client by its /64 and an IPv4 client by its address. Behind a tunnel or reverse proxy, list the address the proxy connects from. Without it, every client behind the proxy shares the proxy's address, its failure limits, its 600 requests an hour without credentials, and one queue of password sign-ins, which run one at a time per address. [Put a reverse proxy with TLS in front](reverse-proxy.md) has an example.

The [threat model](../security/threat-model.md) lists the trust boundaries these settings configure, what each one stops, and the risks left to your network and reverse proxy.

## Request size

The request body limit is 2 MiB by default and 16 KiB under `/oauth/`. The limit applies to every method that carries a body; the server ignores and discards a body sent with `GET`, `HEAD`, or `TRACE`. It refuses a larger body with `413` and a `body-too-large` problem document that carries the limit as `maxBytes`, then closes the connection. `/mcp` keeps its own 4 MiB limit and answers a larger body with a JSON-RPC error. A reverse proxy in front may set a lower limit of its own.

## Email

`RESOLAY_SMTP_URL` is `smtps://user:password@host:465`, or `smtp://` to upgrade with STARTTLS when the server offers it. `RESOLAY_EMAIL_FROM` is an address or `Name <address>`. Unread notifications go out as one email per person once the oldest is 15 minutes old. With neither variable set, email is off. With only one of them set, the server refuses to start.
