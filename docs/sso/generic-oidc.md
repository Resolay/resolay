# Generic OIDC

Register the [redirect URI](index.md#redirect-uri) at the provider. Then use the `generic-oidc` preset with `fields` `issuer`, `clientId`, and `clientSecret`. Resolay reads `<issuer>/.well-known/openid-configuration`. Issuers must use `https`, except `localhost` and `127.0.0.1`. If the provider names its claims differently from `email`, `email_verified`, `name`, and `preferred_username`, change `config.claims` with `PATCH /api/v1/admin/identity-providers/{id}`.
