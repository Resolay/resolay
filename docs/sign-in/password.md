# Password sign-in

**Password sign-in** under **Settings > Administration > Security** is one switch for the whole workspace. While it is on, admins and members alike sign in with a password. While it is off, everyone signs in through an identity provider. It can be off only while an identity provider is enabled, so Resolay refuses to turn it off with none enabled, and refuses to disable or delete the last enabled provider while it is off. A new install has it on. The form that adds an identity provider offers the same choice and applies it together with the new provider.

## Two-factor authentication

When two-factor authentication is on, password sign-in also takes a code from an authenticator app or a recovery code. Each recovery code works once. After 10 wrong codes for one account within 15 minutes, further attempts are refused with a wait. Setup turns it on for the break-glass admin, who cannot turn it off. An admin can reset it for another person; only `resolay-server admin reset-totp` resets it for the break-glass admin. See the [web app](../guide/web-app.md) for setup and recovery codes.
