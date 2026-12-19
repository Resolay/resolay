# Authentik

Use the `authentik-oidc` preset to sign in through Authentik.

After upgrading, add the issuer and any endpoints Resolay contacts directly to `RESOLAY_EGRESS_ALLOW` if they resolve to a private or loopback address. This covers discovery, token, userinfo when needed, and any key-set request. The authorization endpoint is a browser destination and is outside this requirement. With an `https` issuer, the OIDC library requires HTTPS for server requests. See the [outbound address rule](../webhooks.md#outbound-address-rule).

1. In Authentik, create an OAuth2/OpenID provider with client type Confidential, add the [redirect URI](index.md#redirect-uri), and pick a signing key.
2. Create an application that uses the provider. Its slug, such as `resolay`, goes into Resolay.
3. Add the provider to Resolay with a personal access token that has the `admin` scope:

```sh
curl https://resolay.example.com/api/v1/admin/identity-providers \
  --header "Authorization: Bearer $RESOLAY_ADMIN_TOKEN" \
  --json '{"preset": "authentik-oidc", "slug": "authentik", "displayName": "Authentik",
           "fields": {"baseUrl": "https://auth.example.com", "applicationSlug": "resolay",
                      "clientId": "…", "clientSecret": "…"}}'
```

Resolay derives the issuer `https://auth.example.com/application/o/resolay/`. Authentik 2025.10 and later send `email_verified: false` unless a scope mapping says otherwise. With the default `emailTrust: "claim"`, people still sign in through linked identities and through JIT without a domain list, but Resolay neither links existing accounts by email, accepts invites, nor applies `jit.allowedDomains` through Authentik. Add a mapping that asserts verified addresses, or set `emailTrust` to `always` if Authentik vouches for every address.
