#!/bin/sh
# Only needed after changing core.c; photo.wasm is already built. Needs clang and wasm-ld (LLVM 14 or newer).
cd "$(dirname "$0")" && clang --target=wasm32 -O3 -ffast-math -fno-finite-math-only -msimd128 -mbulk-memory -fno-builtin-memset -fno-builtin-memcpy -nostdlib -Wl,--no-entry -Wl,-z,stack-size=1048576 -Wl,--initial-memory=16777216 -Wl,--max-memory=4294967296 -o photo.wasm core.c
