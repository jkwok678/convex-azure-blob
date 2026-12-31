# Publishing

Releases are staged on npm by the
[Release workflow](./.github/workflows/release.yml) when a version tag such as
`v0.2.0` is pushed, and go live once a maintainer approves them on npmjs.com
with 2FA. It uses npm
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
- Allowed actions: leave **publish** and **manage dist-tags** unchecked. The
  workflow only runs `npm stage publish`, which is always allowed, so a
  compromised workflow cannot release on its own.

Once a release has gone out this way, set the package's publishing access to
"Require two-factor authentication and disallow tokens", so the only way to
release is a staged version that a maintainer approves.

The workflow runs in the `npm` GitHub environment, which GitHub creates on the
first run. Add required reviewers to it in the repository settings if you want
to approve each release before it publishes.

## Releasing a version

`main` only accepts changes through a pull request, so the version bump goes
through one too, and only the tag is pushed directly.

1. Start a branch from an up-to-date `main`, with a clean working tree:

   ```sh
   git switch main && git pull
   git switch -c release/next
   ```

2. Run the checks and bump the version. Pick the bump explicitly:

   ```sh
   pnpm run release:patch # 0.2.0 -> 0.2.1: fixes only
   pnpm run release:minor # 0.2.1 -> 0.3.0: new features, or breaking changes before 1.0
   pnpm run release:major # 0.3.0 -> 1.0.0
   ```

   This only edits `package.json`: it does not commit, tag or push. Plain
   `pnpm run release` refuses to guess the bump.

3. Make sure [CHANGELOG.md](./CHANGELOG.md) has an entry for the new version,
   then commit, open a pull request and merge it once CI passes.

4. Tag the merged commit:

   ```sh
   pnpm run release:tag
   ```

   This switches to `main`, pulls it, and pushes a tag for the version in
   `package.json`. It stops if that tag already exists, for example because the
   pull request is not merged yet. The tag starts the Release workflow, which
   stages the version under `latest`.

5. [Approve the staged version](#approving-a-release).

While the version is below 1.0, a breaking change is a minor release. Note it
under **Breaking changes** in the changelog, with migration steps.

### Alpha releases

Follow the same steps, but bump with:

```sh
pnpm run alpha
```

This moves to the next prerelease, for example `0.1.1-alpha.0`, which is staged
under the `alpha` tag. Users install it with `pnpm add convex-azure-blob@alpha`.

To release an alpha of a specific version, set it explicitly instead:

```sh
pnpm run release:check
pnpm version 0.2.0-alpha.0 --no-git-tag-version
```

The npm dist-tag comes from the prerelease name, so `0.2.0-beta.1` publishes
under `beta`.

## What the Release workflow does

1. Checks that the tag matches the version in `package.json`.
2. Runs `pnpm run release:check` against an anonymous local Convex deployment.
3. Runs `npm stage publish --provenance` with the dist-tag worked out from the
   version (npm 11.15.0 or later).

## Approving a release

The workflow only stages the version. To publish it, open the package on
npmjs.com, go to **Staged Packages**, and click **Approve**, or use a terminal:

```sh
pnpm login
pnpm stage list convex-azure-blob
pnpm stage approve <stage-id>   # asks for your 2FA code
```

The dist-tag (`latest`, `alpha`, ...) moves only when you approve. To discard a
staged version instead, run `pnpm stage reject <stage-id>`; a version number
that was staged cannot be reused, so bump it before tagging again.

If the workflow fails before staging, fix the problem, delete the tag
(`git push --delete origin v<version>` and `git tag -d v<version>`), and run
`pnpm run release:tag` again.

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
