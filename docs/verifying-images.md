# Verifying images

The release workflow builds `ghcr.io/resolay/resolay:X.Y.Z` for `linux/amd64` and `linux/arm64`, signs it with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/), and attaches an SBOM and a build provenance for each platform. A release published this way has a **Verify** section in its [GitHub release](https://github.com/Resolay/resolay/releases). Earlier releases, `0.1.0` to `0.3.0` among them, have no such section: they are built for `linux/amd64` only and are not signed. The `main` and `sha-<7 chars>` images are built for both platforms and are not signed.

In the commands below, replace `X.Y.Z` with the version you run. The certificate identity ends with the release tag, which is the version with a `v` in front.

## Check the signature

```sh
cosign verify ghcr.io/resolay/resolay:X.Y.Z \
  --certificate-identity https://github.com/Resolay/resolay/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The command exits with status 0 and prints the signed digest when the image was signed by the release workflow of this repository, run for the tag `vX.Y.Z`. It fails for an image that anyone else built or that was changed after signing.

The signature is keyless. No key is stored anywhere. The certificate names the workflow and the tag, and the signature is recorded in the public Rekor transparency log. The identity is case-sensitive, so write `Resolay/resolay` as shown.

These commands require cosign v3 or later for the release signature format. The release workflow signs and verifies with cosign 3.1.5.

The tags `X.Y` and `latest` move with each release. To verify one of them, pass the identity of the release it points to, or verify by digest:

```sh
cosign verify ghcr.io/resolay/resolay@sha256:… \
  --certificate-identity https://github.com/Resolay/resolay/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Each GitHub release lists its image digest under **Image**.

## Read the SBOM and the provenance

Each platform has its own SBOM, an SPDX document that lists the packages in the image, and its own SLSA provenance, which records how the image was built. They are attached to the image and are not signed separately, so read them from the digest whose signature you checked, not from the tag. Read the digest the tag names, verify that digest, and then read from it with Docker Buildx:

The digest lookup below requires Docker Buildx v0.33.0 or later. With an older Buildx, read the top-level `Digest:` from `docker buildx imagetools inspect ghcr.io/resolay/resolay:X.Y.Z` and set `digest` to that value before running the verification and attestation commands.

```sh
digest=$(docker buildx imagetools inspect ghcr.io/resolay/resolay:X.Y.Z \
  --format '{{ .Manifest.Digest }}') &&
cosign verify "ghcr.io/resolay/resolay@$digest" \
  --certificate-identity https://github.com/Resolay/resolay/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com &&
docker buildx imagetools inspect "ghcr.io/resolay/resolay@$digest" \
  --format '{{ json (index .SBOM "linux/amd64").SPDX }}' &&
docker buildx imagetools inspect "ghcr.io/resolay/resolay@$digest" \
  --format '{{ json (index .Provenance "linux/amd64").SLSA }}'
```

The `&&` stops at the first command that fails, so nothing is read from an image whose signature did not verify.

The digest equals the one the GitHub release lists under **Image**.

Replace `linux/amd64` with `linux/arm64` for the other platform.

## Run the arm64 image

Docker pulls the image for the host's platform, so an arm64 host needs nothing extra:

```sh
docker run --rm ghcr.io/resolay/resolay:X.Y.Z version
```

To run the arm64 image on an amd64 host, the host needs QEMU emulation. Name the platform:

```sh
docker run --rm --platform linux/arm64 ghcr.io/resolay/resolay:X.Y.Z version
```

Both commands print `X.Y.Z`.
