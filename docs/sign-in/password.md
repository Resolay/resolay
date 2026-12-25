# Password sign-in

**Password sign-in** under **Settings > Administration > Security** is one switch for the whole workspace. While it is on, admins and members alike sign in with a password. While it is off, everyone signs in through an identity provider. It can be off only while an identity provider is enabled, so Resolay refuses to turn it off with none enabled, and refuses to disable or delete the last enabled provider while it is off. A new install has it on. `POST /api/v1/admin/identity-providers` takes the same choice as `passwordSignIn` and applies it together with the new provider.

## Turning it off

Turning the switch off needs an active workspace owner with an identity at an enabled identity provider. It does not matter which owner turns it off, or whether an API key does. The break-glass admin never has such an identity, so that account does not count. With the first identity provider, add the provider, link an owner's account under **Settings > Account > Security & access**, and then turn the switch off. While it is off, the last such owner can still be demoted or deactivated, and that owner's only provider can still be disabled while another one is enabled. A [break-glass link](break-glass.md) remains the way back in.

Turning it off ends, in the same request, every session that was opened with a password: by password sign-in, by setup, or by an invite accepted with a password. It also ends every session that does not record how it was opened, which a session from before 0.7.0 does not. Sessions from single sign-on and from a break-glass link stay. Each ended session takes its push subscription with it. API keys and app connections stay, and `resolay-server admin reset-password` ends those of one person. Turning the switch on again brings no session back, and turning it off while it is already off ends none. An open page whose session ended asks for a new sign-in and, like the sign-in page, offers only the identity providers.

The web app asks first, in a dialog that names how many sessions of how many people end, whether yours is one of them, and how you sign in afterwards. `GET /api/v1/admin/auth-policy` answers the same numbers as `passwordSessions`. The `PATCH` answers how many sessions it ended as `sessionsEnded`, and the `setPolicy` entry of the audit log records the same number.

## Two-factor authentication

When two-factor authentication is on, password sign-in also takes a code from an authenticator app or a recovery code. Each recovery code works once. A wrong code at sign-in is a [failed sign-in](#failed-sign-ins). After 10 wrong codes for one account within 15 minutes when turning off two-factor authentication or generating new recovery codes, further codes there are refused with a wait. Setup turns it on for the break-glass admin, who cannot turn it off. An admin can reset it for another person; only `resolay-server admin reset-totp` resets it for the break-glass admin. See the [web app](../guide/web-app.md) for setup and recovery codes.

## Failed sign-ins

Browsers that have never signed in to the account are counted together. After 10 failed sign-ins from them for one email within an hour, Resolay refuses every further one from them for that email, also with the right password, until the oldest of the 10 is an hour old. The sign-in page then says how many minutes are left. A wrong password, a wrong code, and a right password for an account that may not sign in with it all count, and a sign-in that succeeds takes nothing off the count. Resolay answers an email without an account in the same way.

A browser that sends the [known browser cookie](#the-known-browser-cookie) of the account is counted on its own, with 10 failures within an hour for that cookie. The failures of other browsers do not refuse it, also not those from its own address, and its failures do not count for the email. So a person whose email others keep failing with still signs in from a browser they have signed in from before, and so does anyone through an identity provider. A cookie of another account, an expired one, and a value that Resolay never set count like no cookie.

[Authentication](../api.md#authentication) in the API reference has the limit for one address.

## The known browser cookie

A sign-in to an account that has a password also sets the cookie `resolay_browser_<account ID>`. It marks the browser as one that has signed in to that account. It signs nobody in. A browser holds one for each account.

- **In the browser.** The cookie holds 32 random bytes. It is `HttpOnly` and `SameSite=Strict`, and `Secure` when `RESOLAY_PUBLIC_URL` is `https`. The browser sends it only to `POST /api/v1/auth/login`. It lasts 90 days from the sign-in that set it.
- **On the server.** Resolay stores a SHA-256 hash of each cookie and the account's password hash with its account, and at most ten unexpired ones for an account. A password sign-in replaces the cookie that the browser sent, and at ten it deletes the oldest. Setup, an invite accepted with a password, a sign-in link and single sign-on set a new cookie only while the account has fewer than ten.
- **When it ends.** `resolay-server admin reset-password` and deactivating the account delete every stored cookie of the account, and a cookie counts only while the account has the password it was set under. After 100 failed sign-ins with one cookie Resolay deletes it from its store. Signing out and turning password sign-in off keep them.
