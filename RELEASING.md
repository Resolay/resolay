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

4. Watch the **Release** workflow run in the Actions tab, or with `gh run watch`. It checks that the tag is a `0.x` version that equals `package.json`, is on `main`, and is the highest release tag, runs the CI jobs, then publishes.
5. Check the result:
   - The GitHub release `vX.Y.Z` lists the merged pull requests and ends with the image reference `ghcr.io/resolay/resolay:X.Y.Z@sha256:…`.
   - `docker run --rm ghcr.io/resolay/resolay:X.Y.Z version` prints `X.Y.Z`.
6. Add an `## API` section before the `## Image` heading in the release notes. On rerun, the release workflow keeps the notes before `## Image` and writes the heading again with only the current image reference below it. List every item the release deprecates or removes, and every entry that `packages/schema/api-breaking-acknowledged.json` holds for the previous release tag. Those entries no longer apply after this release, and the API check fails until the next pull request deletes them. After the first release that contains `packages/mcp/tools.json`, also delete `packages/mcp/tools.v0.3.0.json`, its fallback entry in `scripts/api-check.ts`, the test of that pinned fallback in `scripts/api-check.test.ts`, and the snapshot's exclusion in `biome.json`. [API stability](docs/api-stability.md) describes the rules.

## Images

| Tag                                     | Pushed by          | Points to                         |
| --------------------------------------- | ------------------ | --------------------------------- |
| `ghcr.io/resolay/resolay:X.Y.Z`         | a release tag      | that release                      |
| `ghcr.io/resolay/resolay:X.Y`           | a release tag      | the newest patch of `X.Y`         |
| `ghcr.io/resolay/resolay:latest`        | a release tag      | the newest release                |
| `ghcr.io/resolay/resolay:main`          | every push to main | the head of `main`, not a release |
| `ghcr.io/resolay/resolay:sha-<7 chars>` | every push to main | that commit on `main`             |

Images are built for `linux/amd64` only. They are not signed and carry no SBOM or provenance attestation yet.

Pin `X.Y.Z`, or `X.Y` to take patches, rather than `latest`. A new minor version can carry a breaking change or a migration, and `latest` moves to it without notice. `docker/compose.yaml` names `latest`, so set the tag you want there.

## When a release run fails

Never move, delete, or re-push a tag once it is pushed. Someone may already have pulled what it named.

- **A flaky step failed**, such as a network error or a timeout: re-run the failed jobs from the Actions tab. The release step creates the release only if it is missing and replaces the image reference with the new digest.
- **Anything else failed**, such as a version mismatch, a tag that is not on `main`, or a failing test: fix the cause on `main` and release the next patch version. The failed tag stays without a release.
- **A published release is broken**: fix it on `main` and release the next patch version.
