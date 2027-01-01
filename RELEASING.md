# Releasing Resolay

A release is a `vX.Y.Z` git tag on the commit on `main` that changes the version to `X.Y.Z`. After the [full checks](CONTRIBUTING.md#the-full-checks) pass on that commit, [`.github/workflows/tag.yml`](.github/workflows/tag.yml) creates the tag and starts [`.github/workflows/release.yml`](.github/workflows/release.yml), which publishes the image and creates the GitHub release.

## Versions

Resolay uses [semantic versioning](https://semver.org) and is on `0.x` until version 1 is announced. On `0.x`:

- **Minor** (`0.2.0` after `0.1.3`) for a breaking change or a new feature, including any database migration or API addition.
- **Patch** (`0.1.4` after `0.1.3`) for fixes only.

The release workflow refuses tags that are not `v0.Y.Z`, so `v1.0.0` and later cannot be released yet.

The root `package.json` holds the version. Every workspace package carries the same version, and CI fails when one differs. `resolay-server version` and `resolay --version` print it, and the server writes it on the first line of its log.

## Cut a release

1. Merge everything the release contains. What is merged after the version pull request is not in the release.
2. Open a pull request that sets the version:

   ```sh
   node scripts/set-version.ts X.Y.Z
   ```

   Title the pull request and its first commit `Release X.Y.Z`, because GitHub titles the merge commit after a pull request's only commit. That title makes the push to `main` run the [full checks](CONTRIBUTING.md#the-full-checks), which the tag needs. A newer push to `main` replaces a **Main** run that has not started, unless the title of its commit starts with `Release `. Before you queue the pull request, check that the latest nightly **Full checks** run passed, or start one with `gh workflow run full.yml`. It finds failures early and does not replace the run on the release commit.

3. Once its checks are green, confirm that the merge queue is empty and that no other pull request into `main` has auto-merge enabled, because GitHub queues those by itself. `gh pr list --base main --limit 1000 --json number,autoMergeRequest --jq '.[] | select(.autoMergeRequest).number'` lists them. Then queue the release pull request alone. Until its queue checks pass and it has merged, queue nothing else and enable no auto-merge.

   From that check until `git ls-remote origin refs/tags/vX.Y.Z` prints the release's exact commit on `main`, neither queue nor enable auto-merge on a pull request that changes a file under `.github/workflows`, because GitHub can then [refuse the tag](#when-a-release-run-fails). If that section calls for the next patch version before the tag is verified, wait until no **Main** or **Release tag** run for the abandoned commit is active. Then merge only the fix that the next patch needs, and hold every other workflow change until the next patch's tag is verified.

4. Watch the **Main**, **Release tag**, and **Release** workflow runs in the Actions tab, or with `gh run watch`. **Main** runs the full checks, and **Release tag** creates `vX.Y.Z` on the merge commit after all of them pass. A check that failed, was cancelled, was skipped or is missing means no tag, and a nightly or manual run does not count. **Release** checks that the tag is the highest release tag and names the commit on `main` that sets `package.json` to that `0.x` version. It uses the Actions API to confirm that the latest **Main** attempt for the push of that exact commit completed successfully with every full check, including when **Release** is started by hand. It then pushes the image for both platforms without a tag and saves the digest in a workflow-run artifact. It checks the SBOMs and that both platforms' provenance names the tagged commit, then signs the image and verifies the signature. Only then does it point `X.Y.Z`, `X.Y`, and `latest` at the image, after checking again that the tag is the highest release tag.
5. Check the result:
   - The GitHub release `vX.Y.Z` lists the merged pull requests and ends with the image reference `ghcr.io/resolay/resolay:X.Y.Z@sha256:…` and the command that verifies its signature.
   - `docker run --rm ghcr.io/resolay/resolay:X.Y.Z version` prints `X.Y.Z`.
   - From a machine that did not build the image, the commands in [Verifying images](https://docs.resolay.com/verifying-images) pass.
6. Add an `## API` section before the `## Image` heading in the release notes. On rerun, the release workflow keeps the notes before `## Image` and rewrites the image block with the current image reference, the cosign signature verification command, and a link to the verifying-images guide at the release tag. List every item the release deprecates or removes, and every entry that `packages/schema/api-breaking-acknowledged.json` holds for the previous release tag. Older entries are ignored with a notice and can be removed when adding the next entry; entries for unknown or newer tags fail the API check. [API stability](https://docs.resolay.com/api-stability) describes the rules.

Publishing runs one job at a time, with room for up to 100 pending publish jobs. The highest release tag check decides which job can move the image tags.

## Images

| Tag                                     | Pushed by      | Points to                                                             |
| --------------------------------------- | -------------- | --------------------------------------------------------------------- |
| `ghcr.io/resolay/resolay:X.Y.Z`         | a release tag  | that release                                                          |
| `ghcr.io/resolay/resolay:X.Y`           | a release tag  | the newest patch of `X.Y`                                             |
| `ghcr.io/resolay/resolay:latest`        | a release tag  | the newest release                                                    |
| `ghcr.io/resolay/resolay:main`          | a **Main** run | the last commit published while it was the head of `main`, no release |
| `ghcr.io/resolay/resolay:sha-<7 chars>` | a **Main** run | that commit on `main`                                                 |

Images are built for `linux/amd64` and `linux/arm64`. Release images are signed with cosign and carry an SBOM and a provenance attestation for each platform. The `main` and `sha-<7 chars>` images are not signed. [Verifying images](https://docs.resolay.com/verifying-images) has the commands and names the early releases that are `linux/amd64` only and unsigned.

Pin `X.Y.Z`, or `X.Y` to take patches, rather than `latest`. A new minor version can carry a breaking change or a migration, and `latest` moves to it without notice. `docker/compose.yaml` names `latest`, so set the tag you want there.

## When a release run fails

Never move, delete, or re-push a tag once it is pushed. Someone may already have pulled what it named.

When there is no tag or no **Release** run after the version pull request is merged:

- **Main failed on the merge commit**: re-run its failed jobs. The tag is created once that run succeeds.
- **The full checks were skipped**: the title of the commit does not start with `Release `. Release the next patch version.
- **Release tag failed because GitHub refused the tag**: the workflow's token cannot tag a commit when `main` has since changed a workflow file. Push the tag to the commit that the error names, then re-run the failed job, which keeps the tag and starts the release:

  ```sh
  git fetch origin main
  git push origin <commit>:refs/tags/vX.Y.Z
  ```

- **Release tag failed because the tag is on another commit**: release the next patch version.
- **Release tag failed for another reason**: re-run its failed job. It keeps a tag that is already on the commit and starts the release if it has not started.

Do not re-run release workflows for tags published before the first signed release. The old publish job writes unsigned image tags, including `latest`.

- If **Release** reports that **Main** is unfinished, let the push run for the tagged commit finish. If it failed or was canceled, re-run it from the Actions tab. Once it succeeds, re-run the failed **Release** jobs. If the run is missing or can no longer be re-run, release the next patch version.
- **A transient failure**, such as an Actions API error or a registry or signing service timeout, calls for re-running the failed jobs from the Actions tab. What the re-run does depends on how far the failed run got:
  - **`X.Y.Z` was not set yet**. The re-run uses the candidate artifact from the same run if it exists. It checks the artifact's tag and commit, checks the image's attestations, and signs the digest if verification with this workflow's identity fails. If there is no recorded candidate, the re-run builds one only if it confirms no earlier attempt pushed an image. If an earlier attempt pushed an image and its candidate record is gone, the re-run stops and you must release the next patch version. It verifies the image before setting any release tags.
  - **`X.Y.Z` was already set**: the re-run does not build. It checks that the image `X.Y.Z` names was signed by the release workflow for this tag, verifies it again, and points `X.Y` and `latest` at the same digest. A published version never changes its digest.
  - **A newer release tag was pushed in the meantime**: the re-run stops before it moves any tag. Leave the failed tag without a release.

  Once the image tags verify, the workflow publishes the GitHub release and updates its image reference.
- **Cosign rejected the signature**. Fix the cause on `main` and release the next patch version.
- **Anything else failed**, such as a tag that is not on the commit that changes the version to it, or a failing test: fix the cause on `main` and release the next patch version. The failed tag stays without a release.
- **A published release is broken**: fix it on `main` and release the next patch version.
