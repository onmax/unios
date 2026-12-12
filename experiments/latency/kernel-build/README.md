# Kernel build environment

[Dockerfile](Dockerfile) follows Undroid `30662224`'s `docker/kernel-build.Dockerfile`: Ubuntu 24.04, clang/lld/llvm 22 from apt.llvm.org, Zig 0.16.0 and Node 24.23.0. It adds `llvm-22-dev`, zlib and zstd headers for the standalone `wasm-ld`, and Binaryen 133 `wasm-opt` for the memory32 lowering. Every download is checked by SHA-256. It builds on amd64 and arm64.

[build-tip.sh](build-tip.sh) builds `kernel.wasm` from Unkernel `8c60aa60` plus [the rebased patches](../unkernel-rebase/). [check-fp16.mjs](check-fp16.mjs) compares the Linux build of the FP16 fixture with the native Apple transcript.

## Inputs

Put these under one cache directory, outside the repository:

```sh
cache=/path/to/unios-build-cache
mkdir -p "$cache/repos" "$cache/tarballs"
git clone https://github.com/pithings/unkernel "$cache/repos/unkernel"
git clone https://github.com/Albermonte/undroid "$cache/repos/undroid"
git -C "$cache/repos/undroid" checkout 306622246db9d315bc8b6bf5f48e9bc8aa5ca476
# lld and cmake only, at the LLVM revision Unkernel pins
git init "$cache/repos/llvm-project" && cd "$cache/repos/llvm-project"
git fetch --depth 1 --filter=blob:none https://github.com/llvm/llvm-project.git ca7933e47d3a3451d81e72ac174dcb5aa28b59d1
git sparse-checkout set lld cmake && git checkout FETCH_HEAD && cd -
curl -fLo "$cache/tarballs/linux-7.3.8.tar.xz" https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.3.8.tar.xz
curl -fLo "$cache/tarballs/unkernel-0.3.0-261208-e33fa0c.tgz" https://registry.npmjs.org/unkernel/-/unkernel-0.3.0-261208-e33fa0c.tgz
```

## Build

```sh
docker build -t unios-kernel-build:local experiments/latency/kernel-build
JOBS=4 experiments/latency/kernel-build/build-tip.sh "$cache"   # --no-test skips zig build test
```

The first run extracts sources into `$cache/tip-build`, runs `zig build test`, builds `libkwemu.a` with JIT and atomics, builds `wasm-ld`, configures and links `vmlinux`, then writes `$cache/out/kernel-tip.wasm` with `wasm-opt -g --memory64-lowering --table64-lowering -O2`. The `-g` matches the published recipe for the served kernel. On Slimbook the cold build took about 25 minutes with `-j4`.

`$cache/tip-build/u` is a Git repository with one commit per patch. To iterate on kwemu, edit there and rerun `build-tip.sh --no-test`: Zig rebuilds the library, make relinks `vmlinux`, and `wasm-opt` lowers it again. Delete `tip-build/u`, `tip-build/linux` or `tip-build/tool` to redo that stage from clean sources.

The script uses rootless Docker on Slimbook, where container root maps to the calling user. With rootful Docker, files in the cache will be owned by root.
