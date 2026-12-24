#!/bin/bash
# Local macOS builds. Only Forge's content-addressed store crosses worktrees.
set -euo pipefail
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"
cd "$(dirname "$0")/.."
if [[ $# -gt 1 || $(uname -s) != Darwin || -n ${CARGO_BUILD_TARGET:-} ]]; then
  echo 'Expected a native macOS build with at most one component argument.' >&2
  exit 2
fi
case "${1:-app}" in
  clipper)
    export CARGO_TARGET_DIR="${PWD%/*}/clipper/target/forge"
    export CARGO_BUILD_BUILD_DIR="$CARGO_TARGET_DIR"
    exec forge build --locked --release --manifest-path ../clipper/Cargo.toml --bin dd-clipper
    ;;
  app)
    export CARGO_TARGET_DIR="$PWD/src-tauri/target/forge"
    export CARGO_BUILD_BUILD_DIR="$CARGO_TARGET_DIR"
    exec node node_modules/@tauri-apps/cli/tauri.js build --runner forge --bundles app -- --locked
    ;;
  *) echo 'Usage: build-forge.sh [app|clipper]' >&2; exit 2 ;;
esac
