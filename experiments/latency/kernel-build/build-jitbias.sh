#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds UniOS's kernel.wasm as build-tip.sh does, plus the per-task JIT
# threshold (../jit-bias/{kwemu,linux}-per-task-jit.patch), inside
# unios-kernel-build:local (./Dockerfile).
#
#   build-jitbias.sh [--no-test] CACHE
#
# SLOTS (default 1024) sets kwemu's compiled-module slots per CPU and TEN
# (default 131072) the tenured op ring; with either changed the output is
# out/kernel-jitbias-s$SLOTS-t$TEN.wasm, else out/kernel-jitbias.wasm.
# Stages live in CACHE/jitbias-build and are skipped when their output
# exists. wasm-ld comes from CACHE/tip-build/tool (run build-tip.sh first).
set -euo pipefail
test=1
if [[ ${1:-} == --no-test ]]; then test=0; shift; fi
cache=$(realpath "${1:?usage: build-jitbias.sh [--no-test] CACHE}")
here=$(cd "$(dirname "$0")" && pwd)
experiments=$(cd "$here/../.." && pwd)
[[ -x $cache/tip-build/tool/wasm-ld ]] || { echo "run build-tip.sh first (needs tip-build/tool/wasm-ld)" >&2; exit 1; }
mkdir -p "$cache/jitbias-build" "$cache/out"
docker run --rm -e TEST="$test" -e JOBS="${JOBS:-4}" -e SLOTS="${SLOTS:-1024}" -e TEN="${TEN:-131072}" \
    -v "$cache:/cache" -v "$experiments:/experiments:ro" unios-kernel-build:local bash -euo pipefail -c '
unkernel_rev=8c60aa603a3e57e385b2abc7217702faf9a6cf81
undroid_rev=306622246db9d315bc8b6bf5f48e9bc8aa5ca476
repos=/cache/repos w=/cache/jitbias-build tool=/cache/tip-build/tool
rebased=/experiments/latency/unkernel-rebase bias=/experiments/latency/jit-bias
export HOME=$w/home ZIG_GLOBAL_CACHE_DIR=$w/home/zig-cache
mkdir -p "$HOME"
git config --global --add safe.directory "*"
git config --global user.name unios && git config --global user.email unios@localhost

if [[ ! -d $w/u ]]; then
    echo "== unkernel $unkernel_rev + rebased patches + per-task JIT"
    mkdir -p "$w/u.tmp" "$w/d"
    git -C "$repos/unkernel" archive "$unkernel_rev" | tar xf - -C "$w/u.tmp"
    git -C "$repos/undroid" archive "$undroid_rev" patches | tar xf - -C "$w/d"
    cd "$w/u.tmp"
    git init -q && git add -A && git commit -qm "unkernel $unkernel_rev"
    for p in "$rebased"/0*.patch; do git apply "$p"; git add -A; git commit -qm "$(basename "$p")"; done
    git apply "$bias/kwemu-per-task-jit.patch"
    cd / && mv "$w/u.tmp" "$w/u"
fi
cd "$w/u"
if [[ $TEST == 1 ]]; then
    echo "== zig build test"
    zig build test -j"$JOBS"
fi
suffix=""
[[ $SLOTS == 1024 && $TEN == 131072 ]] || suffix="-s$SLOTS-t$TEN"
echo "== libkwemu.a (slots $SLOTS, tenured ring $TEN)"
zig build -j"$JOBS" -Dkwemu-jit=true -Dkwemu-atomics=true -Dkwemu-jit-slots="$SLOTS" -Dkwemu-ten-ops="$TEN" --prefix "$w/kw$suffix"

if [[ ! -d $w/linux ]]; then
    echo "== Linux 7.3.8 + Unkernel series + Undroid kernel patches + per-task JIT"
    echo "92e118f37ec9971bb20f91144cc5907fac4af7899f60109681ce2462e0e22eec  /cache/tarballs/linux-7.3.8.tar.xz" | sha256sum --check
    mkdir -p "$w/linux.tmp"
    tar xf /cache/tarballs/linux-7.3.8.tar.xz --strip-components=1 -C "$w/linux.tmp"
    cd "$w/linux.tmp"
    while IFS= read -r name; do
        git apply --whitespace=nowarn "$w/u/kernel/patches/linux/$name"
    done < "$w/u/kernel/patches/linux/series"
    for p in "$w"/d/patches/kernel/*.patch; do git apply --whitespace=nowarn "$p"; done
    git apply "$bias/linux-per-task-jit.patch"
    cd / && mv "$w/linux.tmp" "$w/linux"
fi

echo "== vmlinux"
export KBUILD_BUILD_USER=unios KBUILD_BUILD_HOST=local KBUILD_BUILD_VERSION=jitbias
export KBUILD_BUILD_TIMESTAMP="2026-12-11 00:00:00 UTC"
build=(make -C "$w/linux" O="$w/kernel" ARCH=wasm LLVM="$w/u/kernel/tools/fake-llvm/"
       REAL_LLVM="$tool/" CROSS_COMPILE=wasm64-unknown-unknown- HOSTCC=gcc KWEMU="$w/kw$suffix/lib/libkwemu.a")
[[ -f $w/kernel/.config ]] || "${build[@]}" kw_defconfig kw_smp.config kw_android.config kw_android_smp.config
"${build[@]}" -j"$JOBS" vmlinux

echo "== memory32 lowering"
out=/cache/out/kernel-jitbias$suffix.wasm
wasm-opt "$w/kernel/vmlinux" -g --memory64-lowering --table64-lowering -O2 -o "$out.tmp"
mv "$out.tmp" "$out"
sha256sum "$out"
'
