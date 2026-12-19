# Break-glass

When no admin can sign in, an operator with shell access to the server prints a sign-in link for an admin. The server keeps running.

1. Run the command in the server container:
   - Compose: `docker compose exec resolay resolay-server admin break-glass --email you@example.com`
   - Kubernetes: `kubectl exec deploy/<deployment> -- resolay-server admin break-glass --email you@example.com`
2. Open the printed link in a browser within 5 minutes. The page names the admin it signs in as. Press **Sign in as …** to sign in.
3. Fix what is broken, such as the identity provider or the password sign-in switch under **Settings > Security**.

A link signs in only an active admin, checked both when it is printed and when it is used, and it works while password sign-in is off and whether or not the admin has a password. It works once. Opening the page does not use it, only the button does, so a chat or mail preview cannot spend it. A new link for the same admin replaces the previous one. The server stores only a hash of it. An unknown, used, or expired link shows one message.

The [audit log](../operating/audit-log.md) records each link printed as a `breakGlass` entry, each sign-in through a link as a `login` entry with `via: "sign-in-link"`, and each refused link as a `login` entry with the same `via` and, when the link belonged to someone, a `reason`: `expired`, `not-admin`, or `deactivated`.
