# Releasing

Pushing a tag `vX.Y.Z` starts the release workflow
([release.yml](../.github/workflows/release.yml)). It publishes three npm packages and the relay
image, then creates a GitHub Release. No npm token is stored anywhere.

It publishes these packages, in this order:

1. `@qvan-studio/facta-protocol`
2. `@qvan-studio/facta-relay`
3. `@qvan-studio/facta`

The relay image is `ghcr.io/qvan-studio/facta-relay`.

## Versions

All three packages share one version and are released together. A maintainer bumps the version by
hand in a release pull request.

We do not use changesets:

- The three packages change together. They must agree on one protocol version, so one shared
  version answers which client works with which relay.
- The packages are packed with `bun pm pack`, which turns `workspace:*` into exact versions, and
  published with `npm publish`, which supports trusted publishing. Changesets publishes from the
  package folders, so it would not turn `workspace:*` into versions.
- The changesets GitHub Action opens pull requests. That needs write access for a workflow in a
  public repository.

We will look again if the packages ever need separate versions.

A new tag must be newer than every earlier release. An older one would move npm's `latest` and the
image's `latest` backwards. The `verify` job refuses an older tag: a final version is compared with
the final tags, and a prerelease with every release tag.

The job cannot tell whether a tag was ever released. A mistaken tag that is too high, such as
`v9.0.0`, blocks later releases. If nothing was published from it, a maintainer deletes the tag.

A version with a suffix, such as `1.2.0-rc.1`, is a prerelease. It goes to the npm dist-tag
`next`, does not move the image's `latest`, and its GitHub Release is marked as a prerelease.

## One-time setup

A maintainer does these by hand. Do steps 1, 2, 5 and 6 first, then step 3 right before the first
release. Steps 4 and 7 come after it.

### 1. npm organization

The npm organization `qvan-studio` exists, you are an owner, and two-factor authentication is on
for your npm account.

### 2. Create the three package names

Trusted publishing can only be set up for a package that already exists. Publish a placeholder
`0.0.0` for each name, from your own machine. npm asks for your second factor.

```bash
npm login
for name in facta-protocol facta-relay facta; do
  dir=$(mktemp -d)
  cat > "$dir/package.json" <<JSON
{
  "name": "@qvan-studio/$name",
  "version": "0.0.0",
  "description": "Placeholder. The first release follows.",
  "license": "AGPL-3.0-only",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/Qvan-Studio/facta.git",
    "directory": "packages/${name#facta-}"
  }
}
JSON
  (cd "$dir" && npm publish --access public)
done
```

After the first normal (not prerelease) release, deprecate the placeholders:

```bash
for name in facta-protocol facta-relay facta; do
  npm deprecate "@qvan-studio/$name@0.0.0" "placeholder"
done
```

### 3. Set up the trusted publisher for each package

Do this right before the first release: a new trusted publisher expires if nothing is published
with it within 2 days.

On npmjs.com, open each package, then Settings, Trusted publishing, GitHub Actions:

| Field | Value |
|---|---|
| Organization or user | `Qvan-Studio` |
| Repository | `facta` |
| Workflow filename | `release.yml` (the file name only) |
| Environment | `release` |
| Allowed actions | `npm publish` |

Or, with npm 11.15.0 or newer:

```bash
for name in facta-protocol facta-relay facta; do
  npm trust github "@qvan-studio/$name" --file release.yml --repo Qvan-Studio/facta --env release --allow-publish
done
```

The publisher is tied to the file name `release.yml` and the environment `release`. If you rename
either one, publishing fails until you update all three packages on npmjs.com.

### 4. Close token publishing

Do this after the first successful publish from the workflow. For each package, under Settings,
Publishing access, choose "Require two-factor authentication and disallow tokens". Revoke any npm
token you made for step 2.

### 5. GitHub environment

In the repository, open Settings, Environments, New environment:

- Name: `release`.
- Required reviewers: the maintainers.
- Deployment branches and tags: "Selected branches and tags", with the tag rule `v*`.
- No environment secrets.

Do this before you push any `v*` tag. If the environment does not exist, GitHub creates it without
reviewers, and the publish jobs do not wait for anyone.

### 6. Tag ruleset

In Settings, Rules, create a new tag ruleset for `v*`. Restrict creation, update and deletion, and
put only maintainers on the bypass list.

### 7. Image visibility

After the first image push, open the `facta-relay` package under the organization's Packages, then
Package settings. Set the visibility to Public and check that it is connected to the
`Qvan-Studio/facta` repository. The organization must allow public packages.

## Release

1. Make a branch and set the version:

   ```bash
   bun run release:version X.Y.Z
   ```

   This sets the version in the three packages, in `FACTA_VERSION`
   (`packages/facta/src/ipc/version.ts`) and in `bun.lock`.

2. In [CHANGELOG.md](../CHANGELOG.md), move the entries under `## [Unreleased]` to a new
   `## [X.Y.Z] - YYYY-MM-DD` section.
3. For the first release only, remove the notes that say nothing is published yet: in
   [README.md](../README.md), the [client README](../packages/facta/README.md) and the
   [relay README](../packages/relay/README.md). The package READMEs are shown on npm.
4. Open a pull request named `chore: release vX.Y.Z` and squash-merge it.
5. Tag the merge commit on `main` and push the tag:

   ```bash
   git fetch origin
   git tag vX.Y.Z <merge commit>
   git push origin vX.Y.Z
   ```

6. In the Actions run, approve the `release` environment when asked. Two jobs wait for it:
   `publish-npm` and `publish-image`.
7. Check that `verify-published` passes.

### Check before you tag

These commands run some of the checks of the `verify` job on your machine. They publish nothing.
`release:verify` compares against your local tags, so fetch them first.

```bash
git fetch --tags
bun run build
out=$(mktemp -d)
bun run release:verify vX.Y.Z
bun run release:pack "$out"
bun run release:check-pack "$out" X.Y.Z
bun run release:notes X.Y.Z
```

`release:pack` needs `bun run build` first. `release:notes` prints the changelog section that
becomes the release notes.

## What the workflow does

| Job | What it does |
|---|---|
| `verify` | Checks that the tag is `v<version>`, that every package has that version, that no newer tag blocks it (see [Versions](#versions)), that the commit is on `main` and that the changelog has a section for it. Runs the full build (with the type check), the tests and the dependency check. Packs the three packages, checks the tarballs, installs them in an empty directory, runs `facta --version` and uploads them. |
| `relay-image` | Builds the relay image on an amd64 and on an arm64 runner, starts it and checks that it is healthy, answers `/healthz`, does not run as root and is made for that platform ([relay-image.yml](../.github/workflows/relay-image.yml), which CI runs too). Pushes nothing. |
| `publish-npm` | Publishes the tarballs that `verify` uploaded, in order, with trusted publishing. npm adds provenance. A version that is already on npm is skipped. |
| `publish-image` | Builds the relay image for `linux/amd64` and `linux/arm64`, pushes it with provenance and SBOM attestations, and adds a GitHub attestation. |
| `github-release` | Creates the GitHub Release with the changelog section and the tarballs. |
| `verify-published` | Installs the published version in an empty directory, checks npm signatures and attestations, runs it through `npx`, and checks the image attestation. |

If `verify` or `relay-image` fails, nothing is published.

A normal release tags the image `X.Y.Z`, `X.Y` and `latest`. A prerelease tags it with its full
version only.

## When a job fails partway

Open the run and choose "Re-run failed jobs". `publish-npm` skips the versions that are already on
npm and publishes the rest. The tarballs are kept for 7 days, so re-run within that time.

Do not re-run a failed job of an old release after a newer one is out. "Re-run failed jobs" does not
run `verify` again, so the check for a newer tag does not see it.

A re-run uses the same commit and the same workflow file. If the fix needs a change to either, make
it in a pull request and release a higher version. A published npm version can never be replaced,
so do not try to reuse the number. Fix forward.

## Trial with a prerelease

To test the whole pipeline, release a prerelease such as `0.1.0-rc.1`. Do the one-time setup first,
then follow the [release steps](#release) with that version: it needs its own version bump and
changelog section, because the tag must match the packages.

Expect:

- `verify` passes and two jobs ask for approval.
- The packages are on npm under `next`. `latest` stays on the placeholder until a normal release.
- The image has no `latest` tag from this run.
- `verify-published` passes.

This is a real, public release, and its versions cannot be used again. Never push a test tag for a
commit from an unmerged pull request.
