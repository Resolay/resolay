# Single sign-on

People can sign in through an OpenID Connect provider. Admins add providers with `POST /api/v1/admin/identity-providers`, choosing a preset: `authentik-oidc` for Authentik, `okta-oidc` for Okta, or `generic-oidc` for any provider that supports the authorization code flow with PKCE and a client secret. `GET /api/v1/admin/identity-provider-presets` lists the fields each preset asks for. The client secret is stored encrypted under `RESOLAY_SECRET_KEY` and never returned. For a SAML 2.0 identity provider, see [SAML sign-in](saml.md).

- [Authentik](authentik.md)
- [Okta](okta.md)
- [Generic OIDC](generic-oidc.md)
- [SAML](saml.md)

Workspace admins can add, edit, and delete OpenID Connect providers in the web app under **Administration > Security**. The web app displays and deletes SAML providers; add and edit them through the API. [Password sign-in](../sign-in/password.md) describes the switch that makes single sign-on the only way in.

## Redirect URI

Register the following redirect URI at the OpenID Connect provider. The API returns it as `redirectUri`.

```
<RESOLAY_PUBLIC_URL>/api/v1/auth/sso/<slug>/callback
```

For the SAML ACS URL, see [SAML service provider values](saml.md#service-provider-values).

## How a sign-in finds its account

OpenID Connect sign-in starts at `GET /api/v1/auth/sso/<slug>/start`. See [SAML service provider values](saml.md#service-provider-values) for the SAML start URL. `GET /api/v1/instance` lists the enabled providers. When the provider sends the browser back, the first matching rule decides:

1. An identity already linked to this provider signs in its user, unless the user is deactivated.
2. A trusted email that belongs to a member links the identity and signs the member in, unless the member already has another identity at this provider. Admins are refused and link the provider from **Settings > Security & access** instead. The break-glass admin never signs in through single sign-on.
3. A trusted email with a pending invite creates the account with the invite's role. This works with JIT off, and it is how invited people join while password sign-in is off.
4. With JIT on, a new member account is created. When `jit.allowedDomains` is not empty, only a trusted email in one of those domains qualifies. JIT never creates a second account for an email that already has one.
5. Anything else is refused. The browser goes to `/sign-in?denied=<reason>`, such as `invite-required`, and the page shows why.

Before these rules, the callback refuses a sign-in with `state-mismatch` when the provider answers a different sign-in than the one the browser started, and with `provider-disabled` when the provider is no longer enabled. These refusals also go to `/sign-in?denied=<reason>`.

`emailTrust` decides which emails are trusted: `claim` trusts the provider's `email_verified` for OpenID Connect only, `always` trusts every email, and `never` trusts none. SAML accepts `never` or `always`. Sign-in never changes a role.

## Sign-in methods

A signed-in person links another provider from **Settings > Security & access**, or from a browser session with `POST /api/v1/me/identities/<slug>/link`. The answer is `{ "authorizationUrl": "…" }`. Send the browser there. The OpenID Connect callback links the identity only when the browser is still signed in as the account that started the link. Any session of that account counts for OpenID Connect. Otherwise the callback refuses the link with `session-changed` and sends the browser to `/sign-in?denied=session-changed`. With a session of that account, it sends the browser to `/settings/account/security?link=<slug>&result=<result>`, where `result` is `linked`, `failed` when the provider refused or could not be reached, or the reason the link was refused. See [Link a SAML identity](saml.md#link-a-saml-identity) for the SAML session rule. The break-glass admin is refused before any redirect. An account has at most one identity at each provider, and can link identities at several providers. Linking the same identity again changes nothing. Linking a different identity at a provider the account already has is refused with `provider-already-linked`, and linking an identity that belongs to another account with `identity-in-use`. `GET /api/v1/me/identities` lists links, and `DELETE /api/v1/me/identities/{id}` removes one from a browser session. Resolay refuses to remove the last way into an account: another identity at an enabled provider, or a password while password sign-in is on. `GET /api/v1/me` says with `hasPassword` whether the person has a password.

The [audit log](../operating/audit-log.md) records sign-ins as `ssoLogin` and links as `ssoLink`. A callback with a missing or expired flow cookie writes no entry. Recorded attempts have outcome `success`, `failure` when the provider refused or could not be reached, or `denied` with its `reason`. The reasons include `state-mismatch`, `session-changed`, and `provider-disabled`. Every unlink is recorded as `ssoUnlink`, with outcome `success`, or `denied` with reason `last-sign-in-method`.

## Change or delete a provider

Identity subjects belong to the provider's issuer, so an OpenID Connect provider's `config.issuer` and a SAML provider's `config.idpEntityId` cannot change while identities are linked to the provider. Add a new provider instead. Deleting a provider removes its linked identities. Resolay refuses it with `409 identity-provider-in-use` while an active person linked to it has no identity at another enabled provider, and no password while password sign-in is on.
