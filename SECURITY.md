# Security policy

## Supported versions

While Resolay is on `0.x`, security fixes go into the newest minor version only, as a new patch release.

Older versions get no security fixes. [RELEASING.md](RELEASING.md) explains version numbers and image tags.

## How to report an issue

Report a vulnerability through GitHub's private vulnerability reporting on this repository: open the [**Security** tab](https://github.com/Resolay/resolay/security), then choose **Report a vulnerability**. Do not open a public issue, a discussion, or a pull request for a vulnerability.

Send one report for each issue, and include:

- a summary of the issue and its possible impact,
- the steps to reproduce it,
- the Resolay version, from `resolay-server version`, and the details of the environment, such as the reverse proxy and the identity provider,
- proof-of-concept code, if you have it.

You get an acknowledgment within 7 days. Within 90 days of the report, the project releases a fix or publishes a security advisory.

The [threat model](https://docs.resolay.com/security/threat-model) lists what Resolay protects and which risks remain for operators.

## In scope

- The server, its API under `/api/v1`, and its OAuth endpoints, `/oauth/token` and `/oauth/revoke`
- The web app that the server serves
- Sign-in: passwords, sessions, personal access tokens, agent client credentials, single sign-on, invites, setup, and break-glass links
- Access control between projects, and between members, project admins, workspace admins, and agents
- Webhook signing and delivery, chat notifications, and the outbound address rule
- The SDK, the MCP server, and the CLI in this repository
- The release images at `ghcr.io/resolay/resolay`, and the workflows that build them

## Out of scope

These are out of scope because of the threat model or because testing them harms others:

- Automated scanning of any kind against an instance that you do not operate
- Social engineering of any kind
- Denial-of-service attacks of any kind
- Attacks that need physical access to the victim's computer
- Theoretical attacks without proof that they can be exploited
- Man-in-the-middle attacks
- Clickjacking on pages with no sensitive actions
- A workspace admin who uses a bug to damage their own workspace
- Anything that needs shell access to the server, the database, or `RESOLAY_SECRET_KEY`. The operator who holds them is trusted.

These known issues are not vulnerabilities:

- Missing best practices in HTTP headers, cookies, or TLS settings, with no shown attack. TLS is the job of the operator's reverse proxy.
- The sign-in metadata that `GET /api/v1/instance` answers without credentials. The sign-in page needs it.
- Requests to private addresses that an operator allowed with `RESOLAY_EGRESS_ALLOW`.
- An assumed request to a blocked address through a webhook or chat URL, shown only by an error message. Show a connection to the blocked destination, or content read back from it.
- Dependency advisories and scanner output with no shown path to impact on Resolay.
- Problems in an instance's own setup, such as a weak admin password, a missing `RESOLAY_TRUSTED_PROXIES`, or a published database port.

## We ask you to

- Test only against an instance that you operate, or with the explicit permission of its operator.
- Make a good-faith effort to avoid privacy violations, the destruction of data, and the interruption of a service.
- Keep the vulnerability private until a fix or an advisory is published.

## Verify an image

A [GitHub release](https://github.com/Resolay/resolay/releases) with a **Verify** section has an image that the release workflow signed with cosign. [Verifying images](https://docs.resolay.com/verifying-images) shows how to check the signature, the SBOM, and the provenance. The releases `0.1.0` to `0.3.0` are not signed.

Each release has an **Image** section that names the image with its digest:

```
ghcr.io/resolay/resolay:X.Y.Z@sha256:…
```

To run exactly the image that the release names, pull it by that digest, and use the same reference as the `image` of the `resolay` service in `docker/compose.yaml`:

```sh
docker pull ghcr.io/resolay/resolay:X.Y.Z@sha256:…
```

Docker refuses an image whose content does not match the digest.
