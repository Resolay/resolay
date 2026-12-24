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
7. On the **General** tab, the **Client Credentials** section shows the **Client ID** and the **Client secret**. Keep **Client authentication** set to **Client secret**. The Okta preset uses HTTP Basic, which matches Okta's default **Client secret** authentication. Copy both values.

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

- **Okta domain**: the hostname of your Okta org, such as `example.okta.com`, or your custom domain, such as `login.example.com`. Resolay also accepts the `https://` URL of that hostname. It refuses a path, a port, and plain `http`. For a custom domain, the authorization server must use that domain as its issuer: in Okta, select the custom URL in the authorization server's **Issuer** setting under **Security** > **API**; for the org authorization server, select the custom URL in the app's **Issuer** setting under **Sign On** > **OpenID Connect ID Token**. Resolay checks that the discovered issuer equals `https://<domain>` or `https://<domain>/oauth2/<ID>`, according to the authorization server.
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

The preset sets `emailTrust` to `never`. Okta's developer documentation advises against relying on the `email_verified` claim to decide whether a person has verified ownership of their email address, so Resolay does not treat an Okta email as proof of who the person is unless you say so.

With `never`:

- A person signs in through an identity that is already linked.
- JIT creates an account for a new person when the provider has no domain list.
- Resolay does not link a person to an existing account by email, does not accept a pending invite through Okta, and does not admit anyone through a JIT domain list. An invited person can accept the invite link first, then link Okta from **Settings** > **Security & access**, while password sign-in is on. When password sign-in is off, they can join through Okta if `emailTrust` is `always` (which accepts the invite), or if JIT is on with no domain list (which creates a member account without accepting the invite). With `claim`, Okta can also accept the invite if it sends `email_verified` as `true`.

Set `emailTrust` to `always` when Okta is the authority for the email addresses it sends, which is the usual case when your organization manages its people's addresses in Okta. Then invites and JIT domain lists work through Okta, and a member whose account was created with a [trusted email](index.md#how-a-sign-in-finds-its-account) is linked to it by email. When members move to Okta from a provider that did not trust their email, keep that provider enabled until each of them has signed in through it and linked Okta from **Settings** > **Security & access**. Choose `always` in the **Email trust** field when you add the provider, or pass `"emailTrust": "always"` in the API request.

`claim`, which trusts an email only when Okta sends `email_verified` as `true`, is not recommended for Okta, for the reason above.

Whatever the setting, admins are never linked by email. They link Okta from **Settings** > **Security & access** after signing in another way.

## Okta dashboard tile

This step is optional. To let people open Resolay from their Okta dashboard, edit the app's **General Settings** in Okta:

1. Set **Login initiated by** to **Either Okta or App**.
2. Under **Login flow**, choose the option that redirects to the app to start the sign-in. Do not choose **Send ID Token directly to app (Okta Simplified)**, because Resolay always starts the sign-in itself.
3. Set **Initiate login URI** to `<RESOLAY_PUBLIC_URL>/api/v1/auth/sso/<slug>/start`, for example `https://resolay.example.com/api/v1/auth/sso/okta/start`.

The tile then sends the browser to Resolay, which starts an ordinary sign-in with Okta.

## Generic OIDC with Okta

Use the `generic-oidc` preset when you want to type the issuer yourself. For an Okta app registered for HTTP Basic, pass `"tokenEndpointAuthMethod": "client_secret_basic"` when creating the provider. The generic preset starts with `emailTrust` set to `claim`, which you can change to `never` or `always` as described above.
