# Publishing

Releases are published to npm by the
[Release workflow](./.github/workflows/release.yml) when a version tag such as
`v0.2.0` is pushed. It uses npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no
npm token to keep, and every release gets a
[provenance attestation](https://docs.npmjs.com/generating-provenance-statements).

## One-time setup

On npmjs.com, open the `convex-azure-blob` package settings and add a trusted
publisher:

- Publisher: GitHub Actions
- Organization or user: `jkwok678`
- Repository: `convex-azure-blob`
- Workflow filename: `release.yml`
- Environment name: `npm`

Once a release has gone out this way, set the package's publishing access to
"Require two-factor authentication and disallow tokens" so only the workflow can
publish.

The workflow runs in the `npm` GitHub environment, which GitHub creates on the
first run. Add required reviewers to it in the repository settings if you want
to approve each release before it publishes.

## Before every release

Add an entry for the new version to [CHANGELOG.md](./CHANGELOG.md) and commit
it. The release scripts require a clean working tree.

## Alpha release

```sh
pnpm run alpha
```

This runs every check, bumps the version to the next prerelease (for example
`0.1.1-alpha.0`), commits and tags it, and pushes the commit and tag. The
Release workflow then publishes it under the `alpha` tag. Users install it with
`npm install convex-azure-blob@alpha`.

To release an alpha of a specific version, set it explicitly instead:

```sh
pnpm run release:check
pnpm version 0.2.0-alpha.0
git push --follow-tags
```

The npm dist-tag comes from the prerelease name, so `0.2.0-beta.1` publishes
under `beta`.

## Release

Pick the bump explicitly:

```sh
pnpm run release:patch # 0.2.0 -> 0.2.1: fixes only
pnpm run release:minor # 0.2.1 -> 0.3.0: new features, or breaking changes before 1.0
pnpm run release:major # 0.3.0 -> 1.0.0
```

Each runs every check, bumps the version, commits and tags it, and pushes the
commit and tag. The Release workflow then publishes it under `latest`. Plain
`pnpm run release` refuses to guess the bump.

While the version is below 1.0, a breaking change is a minor release. Note it
under **Breaking changes** in the changelog, with migration steps.

## What the Release workflow does

1. Checks that the tag matches the version in `package.json`.
2. Runs `pnpm run release:check` against an anonymous local Convex deployment.
3. Runs `pnpm publish --provenance` with the dist-tag worked out from the
   version.

If it fails before publishing, fix the problem, delete the tag
(`git push --delete origin v<version>` and `git tag -d v<version>`), and tag
again.

## Trying a build before publishing

```sh
pnpm run build:clean
pnpm pack
```

`pnpm pack` creates a `.tgz` file you can install in another project with
`npm install ./path/to/convex-azure-blob-<version>.tgz`. Delete it afterwards.

## What the checks cover

`pnpm run release:check` installs from the lockfile, rebuilds from scratch, and
runs the unit tests, the Azurite integration tests, lint and typecheck.
