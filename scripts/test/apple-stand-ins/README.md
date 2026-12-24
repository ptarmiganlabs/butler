# Stand-ins for Apple's tools and the build

`scripts/test/release-kit.test.js` puts this folder first on `PATH` and runs the macOS build scripts
(`scripts/release-macos.sh` and `scripts/insider-build-mac.sh`) against what is here, under
`/bin/bash`, in a copy of the repository's `scripts/`.

Each stand-in appends the command line it was given to `$LOG` and does the least the scripts need,
and nothing else:

- `esbuild`, `node` and `npx` stand in for the build: esbuild leaves a file at its `--outfile`, `node
  --experimental-sea-config` leaves `build/sea-prep.blob`, `node -p` prints the version in
  `package.json`, and npx injects nothing. The kit copies `esbuild` to the copy's
  `node_modules/.bin/`, where the scripts call it from. The scripts copy `node` to be the binary they
  build, so it answers `--version` as butler does: with `$FAKE_VERSION` when that is set, exiting with
  `$FAKE_VERSION_EXIT`.
- `codesign` signs nothing and says yes.
- `zip` records the folder it ran in, and makes the archive, empty.
- `git rev-parse --short HEAD` answers `abc1234`.
- `security` and `xcrun` fail. Neither script signs with the Developer ID or notarizes, so neither has
  a reason to call them.

Signing and notarizing are steps of `ci.yaml`'s `sign-macos-arm64` job. `scripts/test/macos-signing.test.js`
runs those, with stand-ins of its own. Apple's side is exercised only by a release, or by a rehearsal:
`gh workflow run ci.yaml --ref master -f rehearse_signing=true`.
