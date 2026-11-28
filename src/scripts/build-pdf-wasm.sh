#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${ROOT_DIR}/rust/pdf_wasm"
OUT_DIR="${ROOT_DIR}/dist/editor/wasm"

rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
cargo build --release --target wasm32-unknown-unknown --manifest-path "${CRATE_DIR}/Cargo.toml"
mkdir -p "${OUT_DIR}"
cp -f "${CRATE_DIR}/target/wasm32-unknown-unknown/release/pdf_wasm.wasm" "${OUT_DIR}/pdf_wasm.wasm"

echo "Built ${OUT_DIR}/pdf_wasm.wasm"
