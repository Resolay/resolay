# Generic OIDC

Register the [redirect URI](index.md#redirect-uri) at the provider. Then use the `generic-oidc` preset with `fields` `issuer`, `clientId`, and `clientSecret`. Resolay reads `<issuer>/.well-known/openid-configuration`. Issuers must use `https`. Plain `http` is accepted only for a loopback host: `localhost`, an IPv4 address that starts with `127.`, or `[::1]`. If the provider names its claims differently from `email`, `email_verified`, `name`, and `preferred_username`, change `config.claims` with `PATCH /api/v1/admin/identity-providers/{id}`.

Resolay sends the client secret in the request body by default. If your provider requires HTTP Basic, set `config.tokenEndpointAuthMethod` to `client_secret_basic` with `PATCH /api/v1/admin/identity-providers/{id}`.

After upgrading, add the issuer and any endpoints Resolay contacts directly to `RESOLAY_EGRESS_ALLOW` if they resolve to a private or loopback address, including `localhost`. This covers discovery, token, userinfo when needed, and any key-set request. The browser connects to the authorization endpoint. With an `https` issuer, the OIDC library requires HTTPS for server requests. Even with a loopback `http` issuer, the outbound address rule requires an explicit allow list entry for each `http` destination. See the [outbound address rule](../webhooks.md#outbound-address-rule).
