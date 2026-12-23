# Releasing Resolay

A release is a `vX.Y.Z` git tag on the head of `main`. Pushing the tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which publishes the image and creates the GitHub release.

## Versions

Resolay uses [semantic versioning](https://semver.org) and is on `0.x` until version 1 is announced. On `0.x`:

- **Minor** (`0.2.0` after `0.1.3`) for a breaking change or a new feature, including any database migration or API addition.
- **Patch** (`0.1.4` after `0.1.3`) for fixes only.

The release workflow refuses tags that are not `v0.Y.Z`, so `v1.0.0` and later cannot be released yet.

The root `package.json` holds the version. Every workspace package carries the same version, and CI fails when one differs. `resolay-server version` and `resolay --version` print it, and the server writes it on the first line of its log.

## Cut a release

1. Open a pull request that sets the version:

   ```sh
   node scripts/set-version.ts X.Y.Z
   ```

2. Merge it once CI is green.
3. Tag the merge commit, which is the head of `main`, and push the tag:

   ```sh
   git fetch origin main
   git tag -a vX.Y.Z -m vX.Y.Z origin/main
   git push origin vX.Y.Z
   ```

4. Watch the **Release** workflow run in the Actions tab, or with `gh run watch`. It checks that the tag is a `0.x` version that equals `package.json`, is on `main`, and is the highest release tag, runs the CI jobs and the [Authentik checklist tests](TESTING.md#the-tests-of-the-script), then publishes. It pushes the image for both platforms without a tag and saves the digest in a workflow-run artifact. It checks the SBOMs and that both platforms' provenance names the tagged commit, then signs the image and verifies the signature. Only then does it point `X.Y.Z`, `X.Y`, and `latest` at the image, after checking again that the tag is the highest release tag.
5. Check the result:
   - The GitHub release `vX.Y.Z` lists the merged pull requests and ends with the image reference `ghcr.io/resolay/resolay:X.Y.Z@sha256:…` and the command that verifies its signature.
   - `docker run --rm ghcr.io/resolay/resolay:X.Y.Z version` prints `X.Y.Z`.
   - From a machine that did not build the image, the commands in [Verifying images](https://docs.resolay.com/verifying-images) pass.
6. Add an `## API` section before the `## Image` heading in the release notes. On rerun, the release workflow keeps the notes before `## Image` and rewrites the image block with the current image reference, the cosign signature verification command, and a link to the verifying-images guide at the release tag. List every item the release deprecates or removes, and every entry that `packages/schema/api-breaking-acknowledged.json` holds for the previous release tag. Those entries no longer apply after this release, and the API check fails until the next pull request deletes them. After the first release that contains `packages/mcp/tools.json`, also delete `packages/mcp/tools.v0.4.0.json`, its fallback entry in `scripts/api-check.ts`, the test of that pinned fallback in `scripts/api-check.test.ts`, and the snapshot's exclusion in `biome.json`. [API stability](https://docs.resolay.com/api-stability) describes the rules.

Publishing runs one job at a time, with room for up to 100 pending publish jobs. The highest release tag check decides which job can move the image tags.

## Images

| Tag                                     | Pushed by          | Points to                         |
| --------------------------------------- | ------------------ | --------------------------------- |
| `ghcr.io/resolay/resolay:X.Y.Z`         | a release tag      | that release                      |
| `ghcr.io/resolay/resolay:X.Y`           | a release tag      | the newest patch of `X.Y`         |
| `ghcr.io/resolay/resolay:latest`        | a release tag      | the newest release                |
| `ghcr.io/resolay/resolay:main`          | every push to main | the head of `main`, not a release |
| `ghcr.io/resolay/resolay:sha-<7 chars>` | every push to main | that commit on `main`             |

Images are built for `linux/amd64` and `linux/arm64`. Release images are signed with cosign and carry an SBOM and a provenance attestation for each platform. The `main` and `sha-<7 chars>` images are not signed. [Verifying images](https://docs.resolay.com/verifying-images) has the commands and names the early releases that are `linux/amd64` only and unsigned.

Pin `X.Y.Z`, or `X.Y` to take patches, rather than `latest`. A new minor version can carry a breaking change or a migration, and `latest` moves to it without notice. `docker/compose.yaml` names `latest`, so set the tag you want there.

## When a release run fails

Never move, delete, or re-push a tag once it is pushed. Someone may already have pulled what it named.

Do not re-run release workflows for tags published before the first signed release. The old publish job writes unsigned image tags, including `latest`.

- **A transient failure**, such as a timeout or a network, registry, or signing service error during cosign verification, calls for re-running the failed jobs from the Actions tab. What the re-run does depends on how far the failed run got:
  - **`X.Y.Z` was not set yet**. The re-run uses the candidate artifact from the same run if it exists. It checks the artifact's tag and commit, checks the image's attestations, and signs the digest if verification with this workflow's identity fails. If there is no recorded candidate, the re-run builds one only if it confirms no earlier attempt pushed an image. If an earlier attempt pushed an image and its candidate record is gone, the re-run stops and you must release the next patch version. It verifies the image before setting any release tags.
  - **`X.Y.Z` was already set**: the re-run does not build. It checks that the image `X.Y.Z` names was signed by the release workflow for this tag, verifies it again, and points `X.Y` and `latest` at the same digest. A published version never changes its digest.
  - **A newer release tag was pushed in the meantime**: the re-run stops before it moves any tag. Leave the failed tag without a release.

  Once the image tags verify, the workflow publishes the GitHub release and updates its image reference.
- **Cosign rejected the signature**. Fix the cause on `main` and release the next patch version.
- **Anything else failed**, such as a version mismatch, a tag that is not on `main`, or a failing test: fix the cause on `main` and release the next patch version. The failed tag stays without a release.
- **A published release is broken**: fix it on `main` and release the next patch version.
