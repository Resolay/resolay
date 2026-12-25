# Break-glass

When no admin can sign in, an operator with shell access to the server prints a sign-in link for an admin. The server keeps running.

1. Run the command in the server container:
   - Compose: `docker compose exec resolay resolay-server admin break-glass --email you@example.com`
   - Kubernetes: `kubectl exec deploy/<deployment> -- resolay-server admin break-glass --email you@example.com`
2. Open the printed link in a browser within 5 minutes. The page names the admin it signs in as. Press **Sign in as …** to sign in.
3. Fix what is broken. Changing identity providers or the password sign-in switch under **Settings > Administration > Security** requires a workspace owner.

A link signs in only an active admin, checked both when it is printed and when it is used, and it works while password sign-in is off and whether or not the admin has a password. When the admin is not a workspace owner, the command says so. It works once. Opening the page does not use it, only the button does, so a chat or mail preview cannot spend it. A new link for the same admin replaces the previous one. The server stores only a hash of it. An unknown, used, or expired link shows one message.

The [audit log](../operating/audit-log.md) records each link printed as a `breakGlass` entry. Opening the page writes no entry. Pressing **Sign in as …** records a `login` entry with `via: "sign-in-link"` whether the sign-in succeeds or is refused. If the server can identify the account for a refused link, it also records the reason as `expired`, `not-admin`, or `deactivated`.
