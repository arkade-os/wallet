# Vendored `@arkade-os` builds

Two tarballs built from `arkade-os/ts-sdk@feat/operator-config-network` at `62dfebd`
([ts-sdk#1378](https://github.com/arkade-os/ts-sdk/pull/1378)):

| File | Package | Why it is here |
| --- | --- | --- |
| `arkade-os-sdk-0.5.21-pr1378-62dfebd.tgz` | `@arkade-os/sdk` | Exports `OPERATOR_URL`, which `src/lib/constants.ts` reads to pick the operator from `VITE_NETWORK` |
| `arkade-os-swap-0.1.23-pr1378-62dfebd.tgz` | `@arkade-os/swap` | Imports `defaultOnchainProvider`, which only the vendored SDK exports |

This is a temporary bridge. Delete it once both packages are published to npm.

## The trap: the SDK's version collides with a published one

`pnpm pack` rewrites swap's `"@arkade-os/sdk": "workspace:*"` to `"0.5.21"`. That version
exists on npm, built before #1378, and has neither export. Left alone, swap installs against
it and fails at import. The `@arkade-os/sdk` entry under `overrides` in `pnpm-workspace.yaml`,
mirrored in `package.json`, forces every copy in the tree to the vendored build. Do not drop
it while the swap tarball declares a bare version.

A healthy install has one `@arkade-os/sdk@` package entry in `pnpm-lock.yaml`, and
`grep -c defaultOnchainProvider node_modules/@arkade-os/sdk/dist/index.js` is non-zero.

## What else comes with it

The branch is ts-sdk `master` plus #1378, so it also carries master's unreleased changes
since 0.5.21 (ts-sdk `CHANGELOG.md`, `[Unreleased]`). On master, swap depends on exactly
`@arkade-os/solver-discovery@0.5.0`, so the wallet moves from 0.4.0 to 0.5.0 to keep one copy.

## Regenerating

```sh
cd ts-sdk && git checkout <sha>
pnpm install --frozen-lockfile
(cd packages/sdk  && pnpm pack --pack-destination /tmp/packed)
(cd packages/swap && pnpm pack --pack-destination /tmp/packed)
```

Copy both into `vendor/` named `<pkg>-<version>-pr<n>-<shortsha>.tgz`. Update the two
`dependencies` in `package.json` and the override in both `pnpm-workspace.yaml` and
`package.json`, then run `pnpm install`. Check with `npx tsc --noEmit`: CI runs no typecheck,
and `vite build` strips types without checking them.

## Removing this

When both packages are on npm, replace the `file:` references with versions, drop the two
`@arkade-os/sdk` overrides and the Dockerfile's `COPY vendor/` line, and delete this directory.
