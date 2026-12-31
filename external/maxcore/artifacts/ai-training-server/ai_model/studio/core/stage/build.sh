#!/bin/sh
# Only needed after changing stage.c; stage.wasm is already built. Needs clang and wasm-ld (LLVM 14 or newer).
cd "$(dirname "$0")" && clang --target=wasm32 -O3 -ffast-math -msimd128 -mbulk-memory -fno-builtin -nostdlib -Wl,--no-entry -Wl,-z,stack-size=1048576 -Wl,--initial-memory=16777216 -Wl,--max-memory=4294967296 -o stage.wasm stage.c
