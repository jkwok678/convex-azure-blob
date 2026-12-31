# Developing guide

## Running locally

```sh
pnpm install
pnpm run dev
```

## Testing

```sh
pnpm install --frozen-lockfile
pnpm run build:clean
pnpm run typecheck
pnpm run lint
pnpm run fallow
pnpm run test
pnpm run test:integration
```

`pnpm run test:integration` starts a local
[Azurite](https://github.com/Azure/Azurite) emulator and runs the client against
it, to check that Azure accepts the URLs the component signs. A second emulator
does the same for Entra ID, with a fake sign-in endpoint. It needs `openssl` on
your `PATH` to create a temporary certificate.

`pnpm run fallow` runs [fallow](https://fallow.tools), which checks for unused
code and dependencies, import cycles, duplicated code and overly complex
functions. Its settings are in [.fallowrc.json](./.fallowrc.json).

## Generated code

`src/component/_generated` and `example/convex/_generated` are committed. CI
regenerates them and fails if the result differs, so after changing the
component or example functions run `pnpm run build:codegen` and
`npx convex codegen` (or keep `pnpm run dev` running) and commit the output.
