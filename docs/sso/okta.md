# Sign in with Okta

Resolay signs people in through Okta with OpenID Connect. The `okta-oidc` preset asks for your Okta domain and, if you use one, a custom authorization server ID, and derives the issuer from them.

## Before you start

- You need a Resolay admin account and an Okta administrator account.
- Pick a slug for the provider in Resolay, such as `okta`. The slug is part of the redirect URI and cannot change later.
- The redirect URI is `<RESOLAY_PUBLIC_URL>/api/v1/auth/sso/<slug>/callback`, for example `https://resolay.example.com/api/v1/auth/sso/okta/callback`. The **New identity provider** form in Resolay shows it as you type the slug.

## Create the app integration in Okta

1. In the Okta Admin Console, go to **Applications and Resources** > **Applications**, click **Create App Integration**, and select **Classic experience** if Okta offers the choice.
2. Select **OIDC - OpenID Connect** as the **Sign-in method** and **Web Application** as the type of app, then click **Next**.
3. Enter an **App integration name**, such as `Resolay`.
4. Under **Grant type**, keep **Authorization Code** selected.
5. Under **Sign-in redirect URIs**, enter the redirect URI from above.
6. Under **Assignments**, choose who may use the app, then click **Save**.
7. On the **General** tab, the **Client Credentials** section shows the **Client ID** and the **Client secret**. Keep **Client authentication** set to **Client secret**. Copy both values.

Resolay sends a PKCE challenge with every sign-in, so the app works whether or not Okta requires PKCE. It asks for the `openid`, `email`, and `profile` scopes, and reads any claim the ID token leaves out from Okta's userinfo endpoint.

## Choose the authorization server

Okta has two kinds of authorization server, and Resolay works with both.

| Authorization server        | Authorization server ID in Resolay                   | Issuer Resolay uses                 | Needs                                |
| --------------------------- | ---------------------------------------------------- | ----------------------------------- | ------------------------------------ |
| Org authorization server    | leave blank                                          | `https://<Okta domain>`             | nothing more; every Okta org has it  |
| Custom authorization server | its ID, such as `default` or `aus9o8wzkhckw9TLa0h7z` | `https://<Okta domain>/oauth2/<ID>` | Okta's API Access Management product |

Use the org authorization server unless you already manage scopes, claims, or access policies on a custom one. To find a custom authorization server's ID, go to **Security** > **API** in the Admin Console. A custom authorization server needs an access policy that allows the Resolay app.

## Add the provider to Resolay

In Resolay, open **Settings** > **Security**, add an identity provider, and choose **Okta**. Fill in:

- **Okta domain**: the hostname of your Okta org, such as `example.okta.com`, or your custom domain, such as `login.example.com`. Resolay also accepts the `https://` URL of that hostname. It refuses a path, a port, and plain `http`.
- **Authorization server ID**: blank for the org authorization server, or the ID of a custom one. IDs are letters and digits and keep their letter case.
- **Client ID** and **Client secret**: the values from Okta. Resolay stores the secret encrypted and never shows it again.

Or use the API with a personal access token that has the `admin` scope:

```sh
curl https://resolay.example.com/api/v1/admin/identity-providers \
  --header "Authorization: Bearer $RESOLAY_ADMIN_TOKEN" \
  --json '{"preset": "okta-oidc", "slug": "okta", "displayName": "Okta",
           "fields": {"domain": "example.okta.com", "authorizationServerId": "",
                      "clientId": "…", "clientSecret": "…"}}'
```

The answer shows the derived `config.issuer` and the `redirectUri` to register in Okta. To move a provider to another authorization server later, add a new provider. Resolay refuses to change the issuer of a provider that people have linked identities with.

## Email trust

The preset sets `emailTrust` to `claim`, which trusts an email only when Okta sends `email_verified` as `true`. Okta sends `true` once it has verified the person's primary email.

For a person whose `email_verified` is `false`:

- They still sign in through an identity that is already linked.
- JIT still creates their account when the provider has no domain list.
- Resolay does not link them to an existing account by email, does not accept a pending invite for them, and does not admit them through a JIT domain list.

Set `emailTrust` to `always` only if every address in your Okta org belongs to the person who holds it. Admins are never linked by email. They link Okta from **Settings** > **Security & access** after signing in another way.

## Generic OIDC with Okta

The `generic-oidc` preset pointed at the same issuer behaves the same as the Okta preset. Use it when you want to type the issuer yourself.
