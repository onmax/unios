#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds UniOS's kernel.wasm on Unkernel 8c60aa60 with the rebased patches in
# ../unkernel-rebase, inside unios-kernel-build:local (./Dockerfile).
#
#   build-tip.sh [--no-test] CACHE
#
# CACHE holds repos/{unkernel,undroid,llvm-project}, tarballs/linux-7.3.8.tar.xz
# and receives tip-build/ (kept between runs) and out/kernel-tip.wasm.
# Every stage is skipped when its output exists, so after editing kwemu in
# CACHE/tip-build/u a rerun rebuilds libkwemu.a, relinks vmlinux and lowers it.
# Delete a stage's directory under tip-build/ to redo it from clean sources.
set -euo pipefail
test=1
if [[ ${1:-} == --no-test ]]; then test=0; shift; fi
cache=$(realpath "${1:?usage: build-tip.sh [--no-test] CACHE}")
here=$(cd "$(dirname "$0")" && pwd)
experiments=$(cd "$here/../.." && pwd)
mkdir -p "$cache/tip-build" "$cache/out"
# Rootless Docker maps container root to the calling user.
docker run --rm -e TEST="$test" -e JOBS="${JOBS:-4}" \
    -v "$cache:/cache" -v "$experiments:/experiments:ro" unios-kernel-build:local bash -euo pipefail -c '
unkernel_rev=8c60aa603a3e57e385b2abc7217702faf9a6cf81
undroid_rev=306622246db9d315bc8b6bf5f48e9bc8aa5ca476
llvm_rev=ca7933e47d3a3451d81e72ac174dcb5aa28b59d1
repos=/cache/repos w=/cache/tip-build patches=/experiments/latency/unkernel-rebase
export HOME=$w/home ZIG_GLOBAL_CACHE_DIR=$w/home/zig-cache
mkdir -p "$HOME"
git config --global --add safe.directory "*"
git config --global user.name unios && git config --global user.email unios@localhost

if [[ ! -d $w/u ]]; then
    echo "== unkernel $unkernel_rev + rebased patches"
    mkdir -p "$w/u.tmp" "$w/d"
    git -C "$repos/unkernel" archive "$unkernel_rev" | tar xf - -C "$w/u.tmp"
    git -C "$repos/undroid" archive "$undroid_rev" patches | tar xf - -C "$w/d"
    cd "$w/u.tmp"
    git init -q && git add -A && git commit -qm "unkernel $unkernel_rev"
    for p in "$patches"/0*.patch; do git apply "$p"; git add -A; git commit -qm "$(basename "$p")"; done
    cd / && mv "$w/u.tmp" "$w/u"
fi
cd "$w/u"
if [[ $TEST == 1 ]]; then
    echo "== zig build test"
    zig build test -j"$JOBS"
fi
echo "== libkwemu.a"
zig build -j"$JOBS" -Dkwemu-jit=true -Dkwemu-atomics=true --prefix "$w/kw"

if [[ ! -d $w/linux ]]; then
    echo "== Linux 7.3.8 + Unkernel series + Undroid kernel patches"
    echo "92e118f37ec9971bb20f91144cc5907fac4af7899f60109681ce2462e0e22eec  /cache/tarballs/linux-7.3.8.tar.xz" | sha256sum --check
    mkdir -p "$w/linux.tmp"
    tar xf /cache/tarballs/linux-7.3.8.tar.xz --strip-components=1 -C "$w/linux.tmp"
    cd "$w/linux.tmp"
    while IFS= read -r name; do
        git apply --whitespace=nowarn "$w/u/kernel/patches/linux/$name"
    done < "$w/u/kernel/patches/linux/series"
    for p in "$w"/d/patches/kernel/*.patch; do git apply --whitespace=nowarn "$p"; done
    cd / && mv "$w/linux.tmp" "$w/linux"
fi

if [[ ! -x $w/tool/wasm-ld ]]; then
    echo "== wasm-ld from LLVM $llvm_rev"
    [[ $(git -C "$repos/llvm-project" rev-parse HEAD) == "$llvm_rev" ]]
    rm -rf "$w/llvm" "$w/lld" "$w/tool" && mkdir -p "$w/llvm" "$w/tool"
    for subtree in lld cmake; do
        git -C "$repos/llvm-project" archive --prefix="$subtree/" "HEAD:$subtree" | tar xf - -C "$w/llvm"
    done
    (cd "$w/llvm" && git apply "$w"/u/kernel/patches/llvm/*.patch)
    cmake -G Ninja -B "$w/lld" -S "$w/llvm/lld" -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ -DLLVM_DIR="$(llvm-config --cmakedir)" \
        -DLLVM_INCLUDE_TESTS=OFF -DLLVM_LINK_LLVM_DYLIB=ON
    cmake --build "$w/lld" -j"$JOBS" --target lldWasm lldCommon
    clang++ -O2 /experiments/clock/lld-main.cpp -I "$w/llvm/lld/include" $(llvm-config --cxxflags --ldflags) \
        -L"$w/lld/lib" -llldWasm -llldCommon -lLLVM-22 -lz -lzstd -o "$w/tool/wasm-ld.tmp"
    for tool in clang llvm-ar llvm-nm llvm-objcopy llvm-objdump llvm-ranlib llvm-readelf llvm-strip; do
        ln -sf "$(llvm-config --bindir)/$tool" "$w/tool/$tool"
    done
    mv "$w/tool/wasm-ld.tmp" "$w/tool/wasm-ld"
fi

echo "== vmlinux"
export KBUILD_BUILD_USER=unios KBUILD_BUILD_HOST=local KBUILD_BUILD_VERSION=tip
export KBUILD_BUILD_TIMESTAMP="2026-12-11 00:00:00 UTC"
build=(make -C "$w/linux" O="$w/kernel" ARCH=wasm LLVM="$w/u/kernel/tools/fake-llvm/"
       REAL_LLVM="$w/tool/" CROSS_COMPILE=wasm64-unknown-unknown- HOSTCC=gcc KWEMU="$w/kw/lib/libkwemu.a")
[[ -f $w/kernel/.config ]] || "${build[@]}" kw_defconfig kw_smp.config kw_android.config kw_android_smp.config
"${build[@]}" -j"$JOBS" vmlinux

echo "== memory32 lowering"
wasm-opt "$w/kernel/vmlinux" -g --memory64-lowering --table64-lowering -O2 -o /cache/out/kernel-tip.wasm.tmp
mv /cache/out/kernel-tip.wasm.tmp /cache/out/kernel-tip.wasm
sha256sum /cache/out/kernel-tip.wasm
'
