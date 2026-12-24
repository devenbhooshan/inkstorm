#!/usr/bin/env bash
# Build the Blood simulation to a freestanding wasm module in docs/.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
here="$root/inkstorm"
W="$root/.tools/wasi-sdk-35.0-arm64-macos/bin"
# Uses BLOOD_CC / BLOOD_WASM_LD if you set them; otherwise a wasi-sdk next to this folder.
export PATH="$root/.blood/bin:$PATH" BLOOD_CC="${BLOOD_CC:-$W/clang}" BLOOD_WASM_LD="${BLOOD_WASM_LD:-$W/wasm-ld}"
cd "$here/sim"
blood build inkstorm.root --cdylib --target wasm32-unknown-unknown --opt 3 -o "$here/docs/inkstorm.wasm" "$@"
ls -la "$here/docs/inkstorm.wasm" | awk '{print $5, $NF}'
