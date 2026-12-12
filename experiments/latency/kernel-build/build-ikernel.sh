#!/bin/sh
# Builds the candidate ikernel: iDroid af443779 with the seven hosted patches
# (as in experiments/hosted/source-README.md), then ../hid/hid-wake.patch,
# ../psynch/psynch-cvsignal.patch, ../display/display-srgb.patch and
# ../jit-bias/ikernel-jit-bias.patch.
#
#   build-ikernel.sh IDROID_SRC ANDROID_NDK_HOME OUT_BIN
#
# IDROID_SRC is an unpatched iDroid tree (for example runtime-sources/upstream/idroid);
# it is copied, not modified. Needs CMake and make. Works with the NDK's
# darwin-x86_64 and linux-x86_64 prebuilt toolchains. JOBS sets parallelism (default 4).
set -eu
src=${1:?usage: build-ikernel.sh IDROID_SRC ANDROID_NDK_HOME OUT_BIN}
ndk=${2:?usage: build-ikernel.sh IDROID_SRC ANDROID_NDK_HOME OUT_BIN}
out=${3:?usage: build-ikernel.sh IDROID_SRC ANDROID_NDK_HOME OUT_BIN}
experiments=$(cd "$(dirname "$0")/../.." && pwd)

case $(uname -s) in
  Darwin) host=darwin-x86_64 ;;
  Linux) host=linux-x86_64 ;;
  *) echo "unsupported build host $(uname -s)" >&2; exit 1 ;;
esac
objcopy=$ndk/toolchains/llvm/prebuilt/$host/bin/llvm-objcopy
[ -x "$objcopy" ] || { echo "missing $objcopy" >&2; exit 1; }
[ -f "$src/CMakeLists.txt" ] || { echo "$src is not an iDroid tree" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$src" "$work/idroid"
for p in launchd/fp16.patch launchd/termination-log.patch launchd/kwemu-scanout/scanout.patch \
  launchd/extra-render-op/scvtf.patch launchd/first-boot/parallel/proc-watch.patch \
  latency/display/display-scale.patch latency/kevent-wake.patch \
  latency/hid/hid-wake.patch latency/psynch/psynch-cvsignal.patch \
  latency/display/display-srgb.patch latency/jit-bias/ikernel-jit-bias.patch; do
  patch -s -d "$work/idroid" -p1 --batch --forward < "$experiments/$p"
done
cmake -S "$work/idroid" -B "$work/build" -G 'Unix Makefiles' \
  -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-33 -DCMAKE_BUILD_TYPE=RelWithDebInfo >/dev/null
cmake --build "$work/build" --target ikernel -j"${JOBS:-4}" >/dev/null
mkdir -p "$(dirname "$out")"
"$objcopy" --strip-debug --remove-section .note.gnu.build-id "$work/build/ikernel" "$out"
ls -l "$out"
sha256sum "$out" 2>/dev/null || shasum -a 256 "$out"
