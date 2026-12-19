# SAML sign-in

People can sign in to Resolay through a SAML 2.0 identity provider. This page shows how to connect Okta, Authentik, or another SAML 2.0 identity provider, and lists what Resolay checks on each sign-in.

Resolay does not sign its requests, does not accept encrypted assertions, and has no single logout.

## Service provider values

Pick the provider's slug first, such as `okta`. The slug is part of every URL below. `<public url>` is your `RESOLAY_PUBLIC_URL`.

| Value                                                   | URL                                             |
| ------------------------------------------------------- | ----------------------------------------------- |
| Assertion consumer service (ACS) URL, HTTP-POST binding | `<public url>/api/v1/auth/saml/<slug>/acs`      |
| Entity ID and audience                                  | `<public url>/api/v1/auth/saml/<slug>/metadata` |
| Sign-in start URL                                       | `<public url>/api/v1/auth/saml/<slug>/start`    |

The entity ID URL also serves Resolay's metadata XML. The metadata is unsigned and names the `emailAddress` NameID format.

SAML sign-in needs an `https` public URL. The cookie that ties a response to the browser is `Secure` and `SameSite=None`, and browsers drop such a cookie over plain `http`. Resolay refuses to enable a SAML provider while `RESOLAY_PUBLIC_URL` is plain `http`, except on `localhost`, addresses in `127.0.0.0/8`, and `[::1]`.

Resolay stores the entity ID when you create the provider. If you change `RESOLAY_PUBLIC_URL`, keep the existing provider: its stored entity ID remains the audience Resolay checks, and the identity provider can keep that old entity ID. Update the ACS URL at the identity provider to `<new public url>/api/v1/auth/saml/<slug>/acs`. The metadata served at the new URL names the stored entity ID and the new ACS URL.

## Okta

1. In the Admin Console, go to **Applications and Resources** > **Applications**.
2. Click **Create App Integration**. If the Admin Console offers **Classic experience**, select it.
3. Select **SAML 2.0** as the **Sign-in method**, then click **Next**.
4. Enter a name, then click **Next**.
5. Enter these SAML settings:
   - **Single sign-on URL**: the ACS URL.
   - **Audience URI (SP Entity ID)**: the entity ID URL.
   - **Name ID format**: **Unspecified**.
   - **Application username format**: **Custom**. Enter `user.getInternalProperty("id")` as the expression for the application username.
   - **Attribute Statements (optional)**: a statement named `email` with the value `user.email`, and a statement named `name` with the value `user.firstName + " " + user.lastName`.
6. Click **Show Advanced Settings**. Set **Response** and **Assertion Signature** so that Okta signs both. Do not set **Assertion Encryption** to **Encrypted**.
7. Click **Next**. On the **Feedback** tab, mark the app as an internal app, then click **Finish**.
8. Assign the app integration to the people who use Resolay.
9. On the **Sign On** tab, copy the **Metadata URL**. Use it as `fields.metadata` when you [add the provider to Resolay](#add-the-provider-to-resolay).

Okta's statement names match Resolay's default attribute names, so `attributes` can stay `{ "email": "email", "name": "name" }`.

Okta sends the user ID as the stable NameID and the email and name as attributes. An email address can be reassigned to another person; if it were used as the NameID, Resolay would resolve the linked identity before checking email trust, allowing the new holder to reach the previous holder's account.

### Start sign-in from Resolay for Okta tiles

The Okta dashboard tile of a SAML app sends a response that answers no request. To keep the tile without [sign-in started at the identity provider](#sign-in-started-at-the-identity-provider):

1. Set `allowIdpInitiated` to `false` for the provider in Resolay.
2. On the SAML app's **General** tab, click **Edit** in **App Settings**. Under **Application visibility**, select **Do not display application icon to users** and **Do not display application icon in the Okta Mobile app**.
3. Go to **Applications and Resources** > **Applications**, click **Browse App Catalog**, and add the **Bookmark App** integration.
4. Enter the Resolay sign-in start URL as the bookmark's URL.
5. Assign the bookmark to the same people as the SAML app.

The bookmark tile opens the start URL, and Resolay sends the request that Okta answers.

## Authentik

These steps follow Authentik 2026.11.

1. In the Admin interface, go to **Applications** > **Applications** and click **New Application**.
2. Enter the **Application Name** and **Slug**, then click **Next**. The slug is part of Authentik's URLs below.
3. Select **SAML Provider** as the **Provider Type**, then click **Next**.
4. On the **Configure SAML Provider** page, under **Protocol settings**, enter these values:
   - **ACS URL**: the ACS URL.
   - **Audience**: the entity ID URL.
5. Under **Advanced protocol settings**, enter these values:
   - **Signing Certificate**: a certificate. Authentik selects one by itself only when exactly one certificate is usable.
   - **Sign assertions**: on. Authentik turns it on by default.
   - **Sign responses**: on. Authentik turns it off by default, and Resolay refuses an unsigned response.
   - **Encryption Certificate**: empty.
   - **Property mappings**: keep the default mappings, which include **authentik default SAML Mapping: Email** and **authentik default SAML Mapping: Name**.
   - **NameID Property Mapping**: empty.
   - **EntityID/Issuer override**: empty.
   - **Service Provider Binding**: **Post**. The form selects it by default.
   - **Default NameID Policy**: **Persistent**.
6. Click **Create Application**.

Resolay requests no particular NameID format. Authentik uses **Default NameID Policy** to decide the NameID for sign-ins started from Resolay or from the Authentik tile. With **Persistent**, both carry the same NameID, the user's hashed ID. Resolay links this stable NameID as the user's subject.

Authentik's default mappings send the email and the name under URI names. Use these attribute names in Resolay:

```json
"attributes": {
  "email": "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "name": "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"
}
```

Use this metadata URL as `fields.metadata` when you [add the provider to Resolay](#add-the-provider-to-resolay):

```
https://auth.example.com/api/v3/providers/saml/<provider id>/metadata/?download
```

`<provider id>` is the number at the end of the provider's page address in the Admin interface. Authentik's **Copy download URL** copies `https://auth.example.com/application/saml/<application slug>/metadata/`, which redirects to the URL above. Resolay does not follow redirects, so use the URL above.

Authentik users can change their own email address, and emails are not unique by default. An email NameID can therefore let one user arrive with another user's subject, which Resolay resolves before checking email trust. Use the persistent NameID and keep the email and name attribute mappings.

### Start sign-in from Resolay for Authentik tiles

The application's tile in the user's library opens `https://auth.example.com/application/saml/<application slug>/init/`, which sends a response that answers no request. To keep the tile without [sign-in started at the identity provider](#sign-in-started-at-the-identity-provider):

1. Set `allowIdpInitiated` to `false` for the provider in Resolay.
2. Edit the application in Authentik. Under **UI settings**, set **Launch URL** to the Resolay sign-in start URL.

The tile then opens the start URL, and Resolay sends the request that Authentik answers.

## Other SAML 2.0 identity providers

Configure the identity provider with these values:

- Send the response with the HTTP-POST binding to the ACS URL.
- Use the entity ID URL as the audience. If the identity provider imports metadata, give it the entity ID URL.
- Sign the response and sign the assertion with RSA-SHA256 and SHA-256 digests. RSA-SHA512 with SHA-512 digests and RSA-PSS with SHA-256 also work. Resolay refuses SHA-1 and every other algorithm.
- Do not encrypt the assertion.
- Send a NameID that stays the same for a person. Any format works.
- Send the email in an attribute. Avoid using an email address as the NameID: an address can be reassigned to another person.
- Send the display name in an attribute.

The identity provider's metadata must contain its entity ID, its signing certificates, and a single sign-on service with the HTTP-Redirect binding.

## Add the provider to Resolay

The admin web form does not create SAML providers yet. Create the provider through the API with a personal access token that has the `admin` scope:

```sh
curl https://resolay.example.com/api/v1/admin/identity-providers \
  --header "Authorization: Bearer $RESOLAY_ADMIN_TOKEN" \
  --json '{"preset": "generic-saml", "slug": "okta", "displayName": "Okta",
           "fields": {"metadata": "https://example.okta.com/<metadata url from the Sign On tab>"},
           "attributes": {"email": "email", "name": "name"},
           "emailTrust": "never", "allowIdpInitiated": true,
           "jit": {"enabled": true, "allowedDomains": []}}'
```

`fields.metadata` takes the identity provider's metadata URL or its metadata XML. Resolay reads the entity ID, the signing certificates, and the HTTP-Redirect single sign-on URL from it.

Resolay fetches a metadata URL when you save the provider. To fetch it again after the identity provider changes its certificates, call `POST /api/v1/admin/identity-providers/{id}/refresh-metadata`. The fetch has these limits:

- The URL must use `https`. Plain `http` works only for `localhost`, addresses in `127.0.0.0/8`, and `[::1]`.
- Resolay does not follow redirects.
- The response can be at most 256 KB, and it must arrive within 5 seconds.
- Resolay refuses private addresses unless `RESOLAY_EGRESS_ALLOW` names them. See [Outbound address rule](../webhooks.md#outbound-address-rule).

Pasted XML does not change until you paste new XML.

## How Resolay identifies a person

- The `NameID` is the person's identity at this provider, in any format. Resolay compares it exactly, including spaces and letter case.
- The email comes from the attribute that `attributes.email` names, `email` by default. Without that attribute, a NameID in the `emailAddress` format is the email.
- The display name comes from the attribute that `attributes.name` names, `name` by default.

Resolay then finds the account as described in [How a sign-in finds its account](index.md#how-a-sign-in-finds-its-account).

## Email trust

SAML has no verified-email flag, so `emailTrust` takes `never` or `always`. `claim` is not available for SAML.

- `never` is the default. Resolay does not link an existing account by email and does not match invites by email. JIT provisioning without `jit.allowedDomains` still creates accounts.
- `always` trusts every address the identity provider sends. Resolay links existing members by email, accepts invites, and applies `jit.allowedDomains`.

With either setting, Resolay never links an admin account by email. An admin signs in another way and links the provider from **Settings > Security & access**. The break-glass admin never signs in through single sign-on.

## Link a SAML identity

SAML linking finishes only in the session that started it. If a different session tries to finish the link, Resolay refuses it with `session-changed`.

## Sign-in started at the identity provider

`allowIdpInitiated` is `true` by default. It lets a person start from the identity provider's dashboard tile, which sends a response that answers no request.

Resolay cannot tie such a response to a browser. A forged link can therefore sign a person in to an account that is not theirs. This attack is called login cross-site request forgery.

With `allowIdpInitiated` set to `false`, Resolay refuses such a response with "This provider does not accept sign-in started at the identity provider. Start from the sign-in page." Make the identity provider's tile open the sign-in start URL instead, as the [Okta](#start-sign-in-from-resolay-for-okta-tiles) and [Authentik](#start-sign-in-from-resolay-for-authentik-tiles) sections show.

## What Resolay checks on each response

Resolay refuses a response unless all of these hold:

- A certificate from the identity provider's metadata signs the response.
- A certificate from the identity provider's metadata signs the assertion. No setting relaxes this check.
- Both signatures use RSA-SHA256, RSA-SHA512, or RSA-PSS with SHA-256 (`sha256-rsa-MGF1`), and their digests use SHA-256 or SHA-512. Resolay refuses every other algorithm, including SHA-1 signatures and SHA-1 digests.
- The assertion contains at least one `AuthnStatement`.
- The assertion's issuer is the entity ID from the metadata.
- The audience is Resolay's entity ID URL.
- The response's `Destination` is the ACS URL.
- One bearer subject confirmation names the ACS URL as `Recipient`, is within its own `NotOnOrAfter`, and answers the same request as the response. No subject confirmation names another `Recipient`.
- The current time is within `NotBefore` and `NotOnOrAfter`, with 60 seconds of clock skew.
- The assertion is at most 5 minutes old, allowing 60 seconds of clock skew.
- Resolay has not accepted this assertion ID before.
- `InResponseTo` names a pending request that this Resolay instance issued in the last 10 minutes.
- The browser that sends the response is the browser that started the request.

The last two checks apply to a response that answers a request. A response that answers no request has no `InResponseTo`, and Resolay accepts it only while `allowIdpInitiated` is `true`.

A refused sign-in returns the browser to the sign-in page, which shows the reason. A refused link returns to **Security & access** with the reason if the starting session is intact; otherwise it goes to the sign-in page with `session-changed`.

A response that is refused after its request was matched also uses up that request. For example, if another browser posts the response, the person must start sign-in again.
