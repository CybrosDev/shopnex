#!/bin/bash
# Our repo has no releases, so upgrade from the upstream release that our main is on.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${PREVIOUS_VERSION:-}" ]; then
  git fetch --quiet --depth=1 origin main
  version="$(git show FETCH_HEAD:modules/api/package.json | node -p 'JSON.parse(fs.readFileSync(0, "utf8")).version')"
  export PREVIOUS_VERSION="v$version"
fi
exec scripts/upgrade-test.sh
