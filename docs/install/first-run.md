# First run

Until the workspace exists, the server prints a setup line on start:

```
Setup: http://localhost:3000/setup#token=…
```

Open that URL to create the workspace and its first admin in the web app, or pass the token to `POST /api/v1/setup`. A restart before setup prints a new token. For automated installs, set `RESOLAY_SETUP_TOKEN` instead. Without HTTP, create the admin from a shell in the container:

```sh
docker compose exec resolay resolay-server admin create --email you@example.com --handle you
```

After 100 wrong setup tokens in 15 minutes from one client address (an IPv6 /64), setup requests from that address return `429` with a `Retry-After` header. The auth audit records the client address for each wrong token and omits the token itself.

The first admin is the break-glass account. It never signs in through single sign-on, and the API cannot demote or deactivate it. It signs in with its password while password sign-in is on, and otherwise through a one-time [break-glass](../sign-in/break-glass.md) link. Everyone else joins through invites (`POST /api/v1/invites`), which an admin shares as a link valid for 7 days.

Setup also creates a first project named after the workspace, with the break-glass admin as its project admin. Its key is the first three letters and digits of the workspace name, such as `ACM` for Acme. When those do not form a valid key, the key is `TASK`.
