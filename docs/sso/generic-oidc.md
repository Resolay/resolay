# Generic OIDC

Register the [redirect URI](index.md#redirect-uri) at the provider. Then use the `generic-oidc` preset with `fields` `issuer`, `clientId`, and `clientSecret`. Resolay reads `<issuer>/.well-known/openid-configuration`. Issuers must use `https`. Plain `http` is accepted only for a loopback host: `localhost`, an IPv4 address that starts with `127.`, or `[::1]`. If the provider names its claims differently from `email`, `email_verified`, `name`, and `preferred_username`, change `config.claims` with `PATCH /api/v1/admin/identity-providers/{id}`.

Resolay sends the client secret in the request body by default. If your provider requires HTTP Basic, set `config.tokenEndpointAuthMethod` to `client_secret_basic` with `PATCH /api/v1/admin/identity-providers/{id}`.
