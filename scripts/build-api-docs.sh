#!/usr/bin/env bash
# Builds the API documentation in docs/api_doc from Butler itself: starts it with the documentation
# config, which needs no Qlik Sense, saves the API description it serves as JSON and YAML, and turns
# that into a page that needs no server.
#
#   npm ci
#   bash ./scripts/build-api-docs.sh
#
# ci.yaml's build-api-docs job runs this on every push to master, and release-kit.yaml on pull
# requests that change a script or a workflow.
set -euo pipefail

# Exact, so that the page changes when the API does and not when a new Redocly is published. Redocly
# brings no packages of its own. Raise it to a version at least a week old, as any other
# (plabs-house-rules, rules/dependencies/release-age.md).
REDOCLY_VERSION=2.84.0

cd "$(dirname "$0")/.."
json=./docs/api_doc/butler-api.json
yaml=./docs/api_doc/butler-api.yaml
html=./docs/api_doc/butler-api.html
served=http://localhost:8081/documentation

if curl -s -o /dev/null "$served"; then
    echo "Port 8081 is taken. Stop what runs there, or its documentation would be saved instead." >&2
    exit 1
fi

# The old files go, so that one this fails to write is missing, and not still the old one.
rm -f "$json" "$yaml" "$html"

node src/butler.js -c ./src/config/config-gen-api-docs.yaml --no-qs-connection &
butler=$!
trap 'kill "$butler" 2> /dev/null || true' EXIT

# Butler answers within seconds. A slow machine gets a minute.
curl -fsS --retry 60 --retry-delay 1 --retry-connrefused -o "$json" "$served/json"
curl -fsS -o "$yaml" "$served/yaml"

kill "$butler"
wait "$butler" 2> /dev/null || true

npx --yes --package="@redocly/cli@$REDOCLY_VERSION" -- \
    redocly build-docs "$yaml" --output "$html"

# Fails if one is missing.
ls -l "$json" "$yaml" "$html"
