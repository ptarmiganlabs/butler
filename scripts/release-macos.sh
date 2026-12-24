#!/usr/bin/env bash
#
# Builds butler's macOS release binary, butler, in the repository root, and
# stages the files that ship beside it in macos-arm64-extras/. The binary gets
# an ad-hoc signature only. Signing for distribution happens elsewhere.
#
#   bash scripts/release-macos.sh     # what CI runs
#
# In a release, ci.yaml's build-macos-arm64 job runs this script,
# sign-macos-arm64 signs and notarizes the binary, package-macos-arm64 zips it
# with macos-arm64-extras/, and publish-macos-arm64 attaches the zip to the
# release. sign-macos-arm64 holds the Apple credentials and runs none of this
# code, which is why this script stops where it does. Butler SOS builds its
# macOS release the same way.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Fixed rather than configurable: ci.yaml's macOS jobs and the release asset
# name use them too.
name=butler
extras=macos-arm64-extras

echo "--- building"
mkdir -p build

# Bundle the app into one file, and turn that into the blob the executable
# carries.
./node_modules/.bin/esbuild src/butler.js --bundle --outfile=./build/build.cjs --format=cjs --platform=node --target=node24 --minify --inject:./src/lib/import-meta-url.js --define:import.meta.url=import_meta_url
node --experimental-sea-config build-script/sea-config.json

# Start from a copy of the Node.js executable. Its own signature goes first:
# postject changes the file, and the signature would no longer match it. An
# earlier build is removed rather than written over, because macOS kills a
# signed binary that changed in place.
rm -f "$name"
cp "$(command -v node)" "$name"
chmod 755 "$name"
codesign --remove-signature "$name"
npx postject "$name" NODE_SEA_BLOB build/sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 --macho-segment-name NODE_SEA

# Apple silicon runs nothing that is not signed, so an ad-hoc signature for
# now. The Developer ID signature replaces it.
codesign --sign - "$name"

# Here because the job that signs the binary never runs it. Some line of its
# output must be the version being built and nothing else: a bare substring
# match would also accept 17.0.10 for 17.0.1, or an error message that happens
# to mention the version. Butler prints a line about where it runs from first.
echo "--- smoke-testing"
version=$(node -p "require('./package.json').version")
if ! reported=$("./$name" --version); then
    echo "::error::The built binary failed to run: --version did not succeed."
    exit 1
fi
if ! grep -qE "^v?${version//./\\.}\$" <<< "$reported"; then
    echo "::error::The built binary reports version '$reported', expected '$version'."
    exit 1
fi
echo "--version reports $version"

# What ships beside the binary, laid out as it is in the release zip: the
# config templates, in config/. This is the one place that layout is defined
# for macOS; package-macos-arm64 zips the signed binary with whatever is
# staged here.
echo "--- staging the other files"
rm -rf "$extras"
mkdir -p "$extras/config"
for template in email_templates slack_templates teams_templates log_appender_xml production_template.yaml schedule_template.yaml; do
    cp -R "src/config/$template" "$extras/config/"
done

echo "--- done"
ls -la "$name"
find "$extras" -type f
