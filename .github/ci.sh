#!/usr/bin/env bash
# Run bash .github/ci.sh in a clean Ubuntu 24.04 checkout with Node 24.24.0 and Rust 1.93.1.
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci --no-audit --no-fund
# lint runs the packaging and Node unit checks. The twin check validates the mutation targets.
node test/lint.js
node test/twins.js --check
cargo test --locked --jobs 2 --manifest-path native/Cargo.toml
