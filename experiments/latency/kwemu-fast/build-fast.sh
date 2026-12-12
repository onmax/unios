#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds out/kernel-fast.wasm: build-jitbias.sh's kernel (Unkernel 8c60aa60 +
# ../unkernel-rebase + ../jit-bias) plus kwemu-fast.patch (a bigger kw_cpu
# and native binary16 FCVTN in the JIT) and linux-kw-cpu-size.patch, inside
# unios-kernel-build:local (../kernel-build/Dockerfile).
#
#   build-fast.sh [--no-test] CACHE
#
# MIB (default 32) is KW_CPU_SIZE in MiB and must match
# linux-kw-cpu-size.patch; TEN (default 1048576) the tenured op ring and
# SLOTS (default 4096) the JIT module slots per CPU. Any value other than the
# defaults writes out/kernel-fast-m$MIB-t$TEN-s$SLOTS.wasm. Stages live in
# CACHE/fast-build and are skipped when their output exists; delete
# CACHE/fast-build/{u,linux} to redo them from clean sources. wasm-ld comes
# from CACHE/tip-build/tool (run ../kernel-build/build-tip.sh first).
set -euo pipefail
test=1
if [[ ${1:-} == --no-test ]]; then test=0; shift; fi
cache=$(realpath "${1:?usage: build-fast.sh [--no-test] CACHE}")
here=$(cd "$(dirname "$0")" && pwd)
experiments=$(cd "$here/../.." && pwd)
[[ -x $cache/tip-build/tool/wasm-ld ]] || { echo "run build-tip.sh first (needs tip-build/tool/wasm-ld)" >&2; exit 1; }
mib=${MIB:-32} ten=${TEN:-1048576} slots=${SLOTS:-4096}
grep -q "^+#define KW_CPU_SIZE ($mib \* 1024 \* 1024)" "$here/linux-kw-cpu-size.patch" ||
    { echo "MIB=$mib does not match linux-kw-cpu-size.patch" >&2; exit 1; }
mkdir -p "$cache/fast-build" "$cache/out"
docker run --rm -e TEST="$test" -e JOBS="${JOBS:-4}" -e MIB="$mib" -e TEN="$ten" -e SLOTS="$slots" \
    -v "$cache:/cache" -v "$experiments:/experiments:ro" unios-kernel-build:local bash -euo pipefail -c '
unkernel_rev=8c60aa603a3e57e385b2abc7217702faf9a6cf81
undroid_rev=306622246db9d315bc8b6bf5f48e9bc8aa5ca476
repos=/cache/repos w=/cache/fast-build tool=/cache/tip-build/tool
rebased=/experiments/latency/unkernel-rebase bias=/experiments/latency/jit-bias fast=/experiments/latency/kwemu-fast
export HOME=$w/home ZIG_GLOBAL_CACHE_DIR=$w/home/zig-cache
mkdir -p "$HOME"
git config --global --add safe.directory "*"
git config --global user.name unios && git config --global user.email unios@localhost

if [[ ! -d $w/d ]]; then
    rm -rf "$w/d.tmp" && mkdir -p "$w/d.tmp"
    git -C "$repos/undroid" archive "$undroid_rev" patches | tar xf - -C "$w/d.tmp"
    mv "$w/d.tmp" "$w/d"
fi
if [[ ! -d $w/u ]]; then
    echo "== unkernel $unkernel_rev + rebased patches + per-task JIT + kwemu-fast"
    rm -rf "$w/u.tmp"
    mkdir -p "$w/u.tmp"
    git -C "$repos/unkernel" archive "$unkernel_rev" | tar xf - -C "$w/u.tmp"
    cd "$w/u.tmp"
    git init -q && git add -A && git commit -qm "unkernel $unkernel_rev"
    for p in "$rebased"/0*.patch "$bias/kwemu-per-task-jit.patch" "$fast/kwemu-fast.patch"; do
        git apply "$p"; git add -A; git commit -qm "$(basename "$p")"
    done
    cd / && mv "$w/u.tmp" "$w/u"
fi
cd "$w/u"
if [[ $TEST == 1 ]]; then
    echo "== zig build test (default kw_cpu, then MIB=$MIB TEN=$TEN SLOTS=$SLOTS)"
    zig build test -j"$JOBS"
    zig build test -j"$JOBS" -Dkwemu-cpu-mib="$MIB" -Dkwemu-ten-ops="$TEN" -Dkwemu-jit-slots="$SLOTS"
fi
suffix=""
[[ $MIB == 32 && $TEN == 1048576 && $SLOTS == 4096 ]] || suffix="-m$MIB-t$TEN-s$SLOTS"
echo "== libkwemu.a (kw_cpu $MIB MiB, tenured ring $TEN, slots $SLOTS)"
zig build -j"$JOBS" -Dkwemu-jit=true -Dkwemu-atomics=true -Dkwemu-cpu-mib="$MIB" \
    -Dkwemu-ten-ops="$TEN" -Dkwemu-jit-slots="$SLOTS" --prefix "$w/kw$suffix"

if [[ ! -d $w/linux ]]; then
    echo "== Linux 7.3.8 + Unkernel series + Undroid kernel patches + per-task JIT + kw_cpu size"
    echo "92e118f37ec9971bb20f91144cc5907fac4af7899f60109681ce2462e0e22eec  /cache/tarballs/linux-7.3.8.tar.xz" | sha256sum --check
    rm -rf "$w/linux.tmp"
    mkdir -p "$w/linux.tmp"
    tar xf /cache/tarballs/linux-7.3.8.tar.xz --strip-components=1 -C "$w/linux.tmp"
    cd "$w/linux.tmp"
    while IFS= read -r name; do
        git apply --whitespace=nowarn "$w/u/kernel/patches/linux/$name"
    done < "$w/u/kernel/patches/linux/series"
    for p in "$w"/d/patches/kernel/*.patch; do git apply --whitespace=nowarn "$p"; done
    git apply "$bias/linux-per-task-jit.patch"
    git apply "$fast/linux-kw-cpu-size.patch"
    cd / && mv "$w/linux.tmp" "$w/linux"
fi
grep -q "define KW_CPU_SIZE ($MIB \* 1024 \* 1024)" "$w/linux/arch/wasm/include/asm/kw_emu.h" ||
    { echo "fast-build/linux has another KW_CPU_SIZE; delete it and rerun" >&2; exit 1; }

echo "== vmlinux"
export KBUILD_BUILD_USER=unios KBUILD_BUILD_HOST=local KBUILD_BUILD_VERSION=fast
export KBUILD_BUILD_TIMESTAMP="2026-12-11 00:00:00 UTC"
build=(make -C "$w/linux" O="$w/kernel" ARCH=wasm LLVM="$w/u/kernel/tools/fake-llvm/"
       REAL_LLVM="$tool/" CROSS_COMPILE=wasm64-unknown-unknown- HOSTCC=gcc KWEMU="$w/kw$suffix/lib/libkwemu.a")
[[ -f $w/kernel/.config ]] || "${build[@]}" kw_defconfig kw_smp.config kw_android.config kw_android_smp.config
"${build[@]}" -j"$JOBS" vmlinux

echo "== memory32 lowering"
out=/cache/out/kernel-fast$suffix.wasm
wasm-opt "$w/kernel/vmlinux" -g --memory64-lowering --table64-lowering -O2 -o "$out.tmp"
mv "$out.tmp" "$out"
sha256sum "$out"
'
