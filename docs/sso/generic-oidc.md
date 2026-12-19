# Generic OIDC

Register the [redirect URI](index.md#redirect-uri) at the provider. Then use the `generic-oidc` preset with `fields` `issuer`, `clientId`, and `clientSecret`. Resolay reads `<issuer>/.well-known/openid-configuration`. Issuers must use `https`. Plain `http` is accepted only for a loopback host: `localhost`, an IPv4 address that starts with `127.`, or `[::1]`. If the provider names its claims differently from `email`, `email_verified`, `name`, and `preferred_username`, change `config.claims` with `PATCH /api/v1/admin/identity-providers/{id}`.

Provider requests follow the [outbound address rule](../webhooks.md#outbound-address-rule). After upgrading, a provider whose issuer or endpoints resolve to a private or loopback address stops working until `RESOLAY_EGRESS_ALLOW` lists it, including a provider on `localhost`.
