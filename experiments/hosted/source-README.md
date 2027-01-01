# UniOS hosted runtime source

This package covers the `ikernel`, `kernel.wasm`, `base.cpio`, and five `sdk/` assets served by UniOS. The manifest identifies the exact runtime bytes by SHA-256. A visitor's firmware disk stays in their browser. The package contains source code, patches, build scripts, and license notices.

After unpacking `runtime-sources.tar.gz`, run the examples from the `runtime-sources` directory. They build or extract runtime files without starting a guest.

## iDroid userspace kernel

`upstream/idroid` contains the `ikernel` sources and CMake configuration from iDroid `af4437796e318682e0c789e52fd98a85ca2c5f87`. See its `LICENSE` for GPL-3.0-or-later and `TRADEMARKS.md` for the upstream marks. This build used Android NDK `29.0.14206865`, Android API 33 and CMake. The display patch supports scale 2 and native scale 3 with the same 390 × 844 point display size. The manifest lists the patches in application order with their SHA-256 values. [iDroid revision](https://github.com/tiann/iDroid/commit/af4437796e318682e0c789e52fd98a85ca2c5f87) · [Android NDK releases](https://developer.android.com/ndk/downloads)

```sh
set -e
work=$(mktemp -d)
cp -R upstream/idroid "$work/idroid"
for name in experiments/launchd/fp16.patch experiments/launchd/termination-log.patch \
  experiments/launchd/kwemu-scanout/scanout.patch experiments/launchd/extra-render-op/scvtf.patch \
  experiments/launchd/first-boot/parallel/proc-watch.patch experiments/latency/display/display-scale.patch \
  experiments/latency/kevent-wake.patch experiments/latency/timebase/a15.patch \
  experiments/latency/input-delivery/directed-condition.patch experiments/latency/startup/smc.patch \
  experiments/latency/hid/hid-fence.patch; do
  patch -d "$work/idroid" -p1 --batch < "unios/$name"
done
cmake -S "$work/idroid" -B "$work/build" \
  -DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-33 -DCMAKE_BUILD_TYPE=RelWithDebInfo
cmake --build "$work/build" --target ikernel -j4
"$NDK_LLVM_BIN/llvm-objcopy" --strip-debug --remove-section .note.gnu.build-id \
  "$work/build/ikernel" "$work/hosted-ikernel"
```

Set `NDK_LLVM_BIN` to the NDK toolchain's `bin` directory. Two independent builds produced the same 1,299,536-byte hosted ELF after stripping debug sections and the build ID. Its SHA-256 is `4fd370b9b22f1c1766fb8e3e84000e7ac3cf4356a4289e508a2488aedf40561f`. The NDK statically links the Android platform libraries. [Android platform libraries](https://android.googlesource.com/platform/bionic/)

## Linux, kwemu and lld

The hosted `--xtlb` profile combines the [kwemu compiler](https://github.com/pithings/unkernel/tree/294f21348e98458a950cb2638f836e27114c7e22) in `upstream/kwemu` with the [Linux port and lld patches](https://github.com/pithings/unkernel/tree/60e46a0ea1a9971d8fed50cc9666614ad649a1ab) in `upstream/linux-port/kernel`. The browser SDK and initramfs use the earlier revision in `upstream/unkernel`. The [Undroid patches](https://github.com/Albermonte/undroid/tree/306622246db9d315bc8b6bf5f48e9bc8aa5ca476) are under `upstream/undroid/patches`. The build script applies the local clock, FP16, clock test and 1,024-set instruction TLB patches from `unios/experiments`.

Get the Linux 7.3.8 source tarball and verify its SHA-256 from `manifest.json`. The lld CMake inputs come from the LLVM monorepo at `ca7933e47d3a3451d81e72ac174dcb5aa28b59d1`. The recipe uses LLVM 22.1.8 including development files, Zig 0.16.0, CMake, Ninja, zlib and zstd development headers on ARM64 Linux. Undroid's `docker/kernel-build.Dockerfile` lists the build dependencies. Binaryen 134 lowers the linked kernel to the browser's memory32 format. [Linux 7.3.8 source](https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.3.8.tar.xz) · [LLVM and lld source](https://codeload.github.com/llvm/llvm-project/tar.gz/ca7933e47d3a3451d81e72ac174dcb5aa28b59d1) · [Binaryen 134](https://github.com/WebAssembly/binaryen/releases/tag/version_134)

The build script checks Git object IDs before extracting clean sources. Set the three directory variables to checkouts of Unkernel (294f213 with 60e46a0 available in its history), Undroid and LLVM at the revisions above. Put `WORK` outside those checkouts and the UniOS checkout so `git apply` operates on the extracted trees.

```sh
unios/experiments/clock/build-linux.sh --xtlb \
  "$UNKERNEL" "$UNDROID" "$LLVM_PROJECT" "$LINUX_7_3_8_TAR_XZ" "$WORK/xtlb"
wasm-opt "$WORK/xtlb/kernel/vmlinux" -g --memory64-lowering --table64-lowering -O2 \
  -o "$WORK/kernel.wasm"
shasum -a 256 "$WORK/kernel.wasm"
```

The served `kernel.wasm` has SHA-256 `02e6e2539cfb82c5dd017a073e4e2b5ee50a384fd2a1ba2f68c7e6cc015d027d`. The archive contains the local build inputs and license texts. The Linux and LLVM base trees are available at the pinned upstream links above. The full kernel build was not repeated for this source package.

## Browser SDK and base initramfs

The SDK uses Unkernel `0.3.0-261208-e33fa0c`. Its source, JavaScript build configuration, dependencies and notices are under `upstream/unkernel`. The local clock generator modifies the release's browser distribution with a default guest clock rate of 1. The hosted build limits the primary worker's cache of read-only hosted disk blocks to 256 MiB plus outstanding reads. The release also embeds the `base.cpio` used by Undroid. The following commands reproduced the five served SDK files and `base.cpio` byte for byte. [Pinned npm release](https://registry.npmjs.org/unkernel/-/unkernel-0.3.0-261208-e33fa0c.tgz)

```sh
set -e
sdk=$(mktemp -d)
curl -fsSLo "$sdk/unkernel.tgz" \
  https://registry.npmjs.org/unkernel/-/unkernel-0.3.0-261208-e33fa0c.tgz
printf '%s  %s\n' 0b150f2c66cba963174b7a90ff82a08b4a1e536b022313e19a893f5f78a24926 \
  "$sdk/unkernel.tgz" | shasum -a 256 -c
tar -xzf "$sdk/unkernel.tgz" -C "$sdk"
python3 unios/experiments/launchd/first-boot/clock/generate.py "$sdk/browser" \
  --dist "$sdk/package/dist" --rate 1
node --input-type=module - "$sdk/browser/web.mjs" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { hostedSdk } from './unios/experiments/hosted/translation-build.mjs';
writeFileSync(process.argv[2], hostedSdk(readFileSync(process.argv[2], 'utf8')));
JS
node --input-type=module - "$sdk/package/dist/unkernel.wasm" "$sdk/base.cpio" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const wasm = await WebAssembly.compile(readFileSync(process.argv[2]));
const [initrd] = WebAssembly.Module.customSections(wasm, 'unkernel.initrd');
writeFileSync(process.argv[3], new Uint8Array(initrd));
JS
```

The initramfs build uses `upstream/unkernel/guest/base/build.sh` with `KW_RELEASE=1`. The bundle includes its guest scripts, kwbox, Vulkan ICD and VA-API sources, build scripts and pinned header versions. The archive's `wland` entry is Unkernel's shell wrapper. Its separate relay executable does not appear in the served archive. The archived initramfs notice is also in the Unkernel guest source tree. [Guest build and licenses](https://github.com/pithings/unkernel/tree/e33fa0cd7c874eda0f3d586eb58832b14ccea7b1/guest)

The served BusyBox binary matches Alpine `busybox-static-1.37.0-r31.apk` for `aarch64`, SHA-256 `965777e06b94bf11981d5f4ecdfcd577879f4b0dda544294d1dd3f72b217bc75`. The package records Alpine aports commit `c3ef5d10e6ef6528852c51f0564963e2f8c1be19`. The sidecar includes BusyBox 1.37.0, musl 1.2.5, utmps 0.1.3.2 and skalibs 2.14.5.0 upstream sources. It also includes Alpine's `APKBUILD` recipes, config and patches for those packages at the same revision. The exact Alpine build environment was not recreated. [Alpine aports pin](https://gitlab.alpinelinux.org/alpine/aports/-/tree/c3ef5d10e6ef6528852c51f0564963e2f8c1be19/main/busybox) · [Matched Alpine package](https://mirror.latigo.net/alpine/v3.24/main/aarch64/busybox-static-1.37.0-r31.apk)

The opt-in translation cache uses the same clock-patched SDK and Linux kernel. In the hosted build, `translationBundle` in `unios/experiments/hosted/translation-build.mjs` takes the generated `web.mjs` and emits separate SDK, primary worker and secondary worker files. Each worker imports the included `translation-cache.mjs`. The sidecar builder reproduces these files and records their SHA-256 digests in the manifest's `translationAssets` field. The cache's per-user WebAssembly payloads and profiles live in browser storage.

## Recreate the sidecar

`packageSources({ runtime, out, cache })` in `unios/experiments/hosted/source-package.mjs` verifies the built site and reads source inputs from a local cache. Run the `--inputs` command below for the public URLs, cache filenames and SHA-256 values. Set `UNIOS_SOURCE_CACHE` to the cache path, or use the workspace's `.build/open-sources` directory. `UNIOS_IDROID_SOURCE`, `UNIOS_UNKERNEL_SOURCE` and `UNIOS_UNDROID_SOURCE` can point at local Git repositories containing the pinned objects, or at the verified archives. The CLI writes to `.build/site/sources` by default.

```sh
node experiments/hosted/source-package.mjs --inputs
node experiments/hosted/source-package.mjs "$UNIOS_RUNTIME" .build/site
cd .build/site/sources
shasum -a 256 -c SHA256SUMS
```
