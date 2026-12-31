# Releases

GitProxy has a standardized release process to ensure they are done in a timely manner, and to prevent extensive merge conflicts. We encourage contributors to read this before opening a PR.

## TL;DR on how to release

1. When all issues in a milestone are completed, close it. This will generate a PR that bumps the project version
2. Review and merge the `package.json` bump
3. Make a branch from `main` called `release/X.Y`. This will generate a draft release, visible on [our Releases page](https://github.com/finos/git-proxy/releases).
4. Check the release notes, then click Publish. This will automatically [publish to NPM](https://www.npmjs.com/package/@finos/git-proxy).
5. Verify that NPM release was published correctly (see [Verifying a Release](#verifying-a-release)).

## Branching Strategy

GitProxy follows a [GitLabFlow branching strategy](https://about.gitlab.com/topics/version-control/what-is-gitlab-flow/) with **cascade-based merging** for bugfixes as opposed to cherry-picking. [This blogpost](https://blog.joshuins.com/implementing-cascading-merges-in-github-actions-part-1-99a907e566f3) explains in more detail how cascade-based merging works. See this [StackExchange discussion](https://softwareengineering.stackexchange.com/questions/460758/is-cascade-merging-forward-porting-riskier-than-backporting) for pros and cons of cascade-based merging.

There are two types of long-lived branches in GitProxy: `main`, and release branches named `release/X.Y` (example: `release/2.1`). The `main` branch is where we integrate any new PRs. Every feature, refactor, dependency bump, documentation improvement, etc., is opened as a PR against `main`.

When a milestone reaches completion, we cut a `release/X.Y` branch from `main`, and from that point **the branch's scope is frozen**. Only bugfixes are allowed into the release branch.

When a bug affecting a released version is reported, we **open a PR against the oldest supported release branch containing the bug**. After the fix is merged to that branch, we **merge it forward**. Suppose we support the following versions: `1.1`, `2.2` and `3.0`. If a bug affecting `2.2` is discovered, we first merge the fix into `2.2`. Then, we merge `2.2` into `3.0`, which ensures that all affected, supported versions inherit the bugfix. Since commit identity is preserved, a single SHA exists on all branches the fix was applied to. We can then easily audit that a particular version contains a fix by using `git merge-base --is-ancestor`.

PRs and merges against `release/*` branches run the same CI checks as `main` (including unit/e2e tests, NPM package smoke tests, CodeQL, and CVE scanning).

Features and changes other than bugfixes never go into a release branch. If you want a feature included in the next minor release, you should target `main` so it gets picked up in the next milestone.

## Release Planning

GitProxy uses [GitHub milestones](https://github.com/finos/git-proxy/milestones) to plan minor and major releases. Milestones have a fixed scope and a target deadline which we agree upon during our fortnightly [Community Meeting](https://github.com/finos/git-proxy#contact). The deadline serves as the intended release date, and allows GitProxy to keep a predictable cadence.

Historically, GitProxy has had [trouble with scope creep](https://github.com/finos/git-proxy/discussions/1442) delaying releases. To remediate this, new features are added to future milestones rather than existing ones, save for rare exceptions. When every issue in a milestone is closed, we create the corresponding `release/X.Y` branch from `main` and the scope is officially frozen.

Patch releases, on the other hand, are excluded from milestone planning as they follow the cascade-merge process described earlier. This means we can ship fixes as soon as they're completed regardless of the planning cycle.

## Versioning

GitProxy follows [Semantic Versioning](https://semver.org/):

- Breaking changes: bump the major version (`1.4.5` bumps to `2.0.0`)
- Backward-compatible features: bump the minor version (`1.4.5` bumps to `1.5.0`)
- Bugfixes, maintenance, documentation, etc.: bump the patch version (`1.4.5` bumps to `1.4.6`)

Version bumps are computed automatically by our release drafter workflow, based on this [configuration file](https://github.com/finos/git-proxy/blob/main/.github/release-drafter-config.yml). Thus, we encourage contributors to label their PRs and commits appropriately as described below.

## Pull Request Conventions

Both release notes and the release drafter workflow rely on [conventional commit](https://www.conventionalcommits.org/en/v1.0.0/)-style PR titles for automatic tagging.

- `feat:` labels the PR as a feature (minor bump)
- `fix:` labels the PR as a bugfix (patch bump)
- `break:` labels the PR as a breaking change (major bump)
- Adding an exclamation mark (ex: `feat!:`) also labels the PR as a breaking change (major bump)
- Other prefixes map to the maintenance categories defined in `release-drafter.yml`

Release notes use PR titles directly. They should be written as user-facing changelog entries, in other words: in present tense, descriptive, and free of administrative references (meetings, etc.) or jargon.

- **Good:** fix: handle crashing on empty proxy config
- **Not good:** fix: bug from last community call

Keep in mind that maintainers may adjust the labels manually if appropriate.

## Release Process

The release process varies depending on whether you're cutting a new release or patching an existing one. See the section below on [How to Patch an Existing Release](#publishing-a-patch-release).

### New release

For new releases, you must first close the [related milestone](https://github.com/finos/git-proxy/milestones). This will generate a PR bumping `package.json` and `package-lock.json`. Once that PR is merged into `main`, make a new branch from `main` called `release/X.Y`, where `X` is the major version and `Y` is the minor version to which you want to bump.

This will generate a draft release in our [Releases](https://github.com/finos/git-proxy/releases) page. Edit the release notes if necessary, and then click Publish. This will also automatically publish to NPM.

The actual release process is largely automated via two GitHub Actions workflows: [`release-drafter.yml`](https://github.com/finos/git-proxy/blob/main/.github/workflows/release-drafter.yml) and [`npm.yml`](https://github.com/finos/git-proxy/blob/main/.github/workflows/npm.yml).

### Release Drafter

This workflow runs whenever:

1. You create a `release/*` branch from `main`
2. You push to an existing `release/*` branch

It generates a draft GitHub Release, which is kept up-to-date with a categorised changelog and the right version number. The release drafter action can be customized in [release-drafter-config.yml](https://github.com/finos/git-proxy/blob/main/.github/release-drafter-config.yml).

When a release is ready to ship, a maintainer:

1. Reviews the draft for the relevant `release/*` branch
2. Edits the release notes if necessary (for instance, adding a migration guide for breaking changes)
3. Clicks Publish.

Publishing creates a git tag, and triggers the `npm.yml` workflow described below.

### Publish to NPM

This workflow runs whenever you publish a GitHub release. A PR bumping the `package.json` version will be automatically generated via the [Bumper Workflow](https://github.com/finos/git-proxy/blob/main/.github/workflows/version-bump.yml) when closing the milestone. If for any reason the workflow failed, or got the version wrong, you can make your own PR bumping `./package.json` and `./package-lock.json`, or [trigger the workflow manually](https://github.com/finos/git-proxy/actions/workflows/version-bump.yml) with your desired version.

When a GitHub release is published, the [`Release SBOM` workflow](https://github.com/finos/git-proxy/blob/main/.github/workflows/sbom.yml) also generates a CycloneDX SBOM (`git-proxy-sbom.cdx.json`) and attaches it to the release assets.

As detailed in [`npm.yml`](https://github.com/finos/git-proxy/blob/main/.github/workflows/npm.yml), it:

1. Builds `@finos/git-proxy`
2. Verifies that `package.json` and `package-lock.json` record the same version (will fail otherwise)
3. Detects whether it's the latest version according to the current `package.json`

- If it's the latest version, it gets tagged as `'latest'` which is the default version that gets installed when calling `npx @finos/git-proxy`
- If it's a maintenance release on an older line, it gets tagged as `release-X.Y` so users can pin it explicitly if needed (either via the tag, or the version itself)

4. Publishes `@finos/git-proxy` to NPM with the tag from above. It will fail if the version is already on NPM

Note that release branches only publish correctly if the `npm.yml` file is updated (release lines prior to 2.4 do not support this by default).

### Publishing a Patch Release

For patch releases, the same process applies. The only difference is that first we must perform the cascade-based merge flow from above:

1. Make a PR against the release branch for the **earliest supported version** where the bug can be reproduced. The PR must include the bugfix, and also bump `package.json` and `package-lock.json` to the next patch version. Note that deprecated versions need not inherit the fix.
2. Merge the PR. If you forgot to bump `package.json`, you can generate a patch bump PR by using [this release branch bumper workflow](https://github.com/finos/git-proxy/actions/workflows/release-branch-bump.yml). Just set the branch version you want to target, such as `2.2`.
3. Once the bugfix and the version bump is merged, a draft release will be generated in our [Releases page](https://github.com/finos/git-proxy/releases). **Publish this release** before merging additional PRs to the release branch, or performing the cascade merges. **Don't forget to uncheck the "Set as latest release" default option** when publishing the release.
4. Once a patch has been published, you can cascade-merge the release branch into the next supported version. For example, if the currently supported versions are `2.2` and `3.0`, we will first publish a patch on `2.2` and then merge (AKA cascade) `release/2.2` into `release/3.0`. Then, we repeat the version bumping and publishing process.

### Cheatsheet and Troubleshooting

The flows are roughly as follows:

#### Releases

1. You merge new PRs to `main`
2. When a milestone is closed, a PR is autogenerated to bump the GitProxy version in `package.json` and `package-lock.json`. This is necessary for correctly publishing to NPM.
3. Make a `release/X.Y` branch to freeze feature development. New features and improvements go into `main`, not into the `release/X.Y` branch
4. Upon creating the branch, a draft release is automatically generated.
5. Review the draft release notes, and click Publish if appropriate. This will automatically build and publish to NPM

#### Patches

1. Figure out which is the earliest _supported_ version where the bug can be reproduced. Suppose the latest two major versions are supported (`1.20.x` and `2.2.x`), then we only care about reproducing the bug on `release/1.20` and `release/2.2`.
2. Fix the bug and make a PR against the relevant version
3. In this PR, you **must** also bump the GitProxy version on all relevant `package.json` files for publishing to NPM (ex: `1.20.0` -> `1.20.1`). If you forgot to bump, you can easily generate a PR for it by using [release-branch-bump.yml](https://github.com/finos/git-proxy/actions/workflows/release-branch-bump.yml)
4. Once the PR is merged, a draft release will be generated to bump the patch version
5. Review the draft release notes and publish if appropriate. This will automatically **update** the NPM `release-1.20` line with the patched package. **Tip: Don't forget to uncheck the "Set as latest release" default option**
6. Then, make a PR to merge the `release/1.20` branch into `release/2.2`. **Don't forget to bump the GitProxy version for the new line too** (ex: `2.2.0` -> `2.2.1`)
7. Repeat steps 4-6 until all the supported versions have been published to both GitHub and NPM

#### Troubleshooting

##### My draft release got overwritten!

This usually happens when forgetting to publish the draft for an older release branch (during cascade merges).

Just re-run the `release-drafter.yml` workflow from the related release branch. Example: If your `1.2.x` draft got overwritten, go to the [Release Drafter action page](https://github.com/finos/git-proxy/actions/workflows/release-drafter.yml), click on the run matching the latest `release/1.2` branch, and then click "Re-run all jobs".

##### I published the draft release and forgot to bump the `package.json`s!

Usually, this will fail to publish to NPM at all, though it still generates a bad GitHub release. Just delete the bad release from the [GitHub releases page](https://github.com/finos/git-proxy/releases), delete the old related tag, then use the [release branch bumper workflow](https://github.com/finos/git-proxy/actions/workflows/release-branch-bump.yml) to make a PR against the relevant `release/X.Y` branch bumping the `package.json` versions. Once that PR is merged, publish the draft release making sure that a new tag is being created. This should trigger the NPM publish workflow and publish the updated package or override the existing one.

## Security Updates

Security fixes are provided for supported release lines as described in [`SECURITY.md`](https://github.com/finos/git-proxy/blob/main/SECURITY.md#supported-versions-and-security-updates). In general, the latest released minor line receives security updates; older lines may receive critical/high fixes at maintainer discretion and otherwise stop receiving security updates when a newer line is released.

## Verifying a Release

GitProxy releases are published as:

- a GitHub Release/tag (`vX.Y.Z`) on [github.com/finos/git-proxy](https://github.com/finos/git-proxy/releases)
- an npm package: [`@finos/git-proxy`](https://www.npmjs.com/package/@finos/git-proxy)
- a Docker image (for selected releases): `finos/git-proxy` on Docker Hub

### Verify integrity / authenticity (OSPS-DO-03.01)

1. **Confirm the GitHub tag and commit**
   - Open the GitHub release and confirm the tag (for example `v2.4.0`) and the target `release/X.Y` branch/commit.
   - Verify the tag/commit locally:

   ```bash
   git fetch --tags origin
   git tag -v vX.Y.Z        # if the tag is signed locally verifiable
   git rev-parse vX.Y.Z^{}
   ```

   If a tag is not GPG-signed, verify the release commit by comparing the commit SHA shown on the GitHub release page with the commit in the official repository.

2. **Verify the npm package metadata and integrity**
   - Check the published version and dist metadata:

   ```bash
   npm view @finos/git-proxy@X.Y.Z version dist.integrity dist.shasum dist.tarball
   ```

   - Download the package tarball and inspect its contents:

   ```bash
   npm pack @finos/git-proxy@X.Y.Z
   tar -tzf finos-git-proxy-X.Y.Z.tgz | head
   ```

   - Compare the package contents with the source at the release tag (for example `package.json` version, `LICENSE`, `NOTICE`, and built `dist/` outputs expected for the release).

3. **Verify the release SBOM**
   - Download the CycloneDX SBOM asset (`git-proxy-sbom.cdx.json`) attached to the GitHub release.
   - Use it to confirm the dependency inventory for the released version with your SBOM/vulnerability tooling.

4. **Verify the Docker image (if used)**
   - Pull the image by immutable version tag and inspect its digest:

   ```bash
   docker pull finos/git-proxy:X.Y.Z
   docker image inspect finos/git-proxy:X.Y.Z --format '{{index .RepoDigests 0}}'
   ```

### Verify release author identity / process (OSPS-DO-03.02)

1. **GitHub release identity**
   - The GitHub release page shows the account that published the release. Confirm the publisher is a project maintainer.
   - Confirm the release tag points to a commit in the official `finos/git-proxy` repository.

2. **npm publish identity**
   - The `@finos/git-proxy` npm package is published by the [`Publish to NPM` GitHub Actions workflow](https://github.com/finos/git-proxy/blob/main/.github/workflows/npm.yml).
   - The workflow is triggered by a GitHub `release.published` event. To verify the publishing process for a release, locate the corresponding `Publish to NPM` workflow run for the release tag in [GitHub Actions](https://github.com/finos/git-proxy/actions/workflows/npm.yml) and confirm it completed successfully from the expected release/tag.

3. **Docker publish identity**
   - Docker images are published by the [`Publish Docker Image` GitHub Actions workflow](https://github.com/finos/git-proxy/blob/main/.github/workflows/docker-publish.yml) on release publication (for the `finos/git-proxy` repository). Verify the corresponding workflow run for the release.

If verification fails (unexpected publisher, tag mismatch, checksum mismatch, or missing expected release assets), do not install the artifact and report the issue privately per [`SECURITY.md`](https://github.com/finos/git-proxy/blob/main/SECURITY.md).

## Questions

If you have any questions or suggestions regarding releases, feel free to [open a discussion](https://github.com/finos/git-proxy/discussions).
