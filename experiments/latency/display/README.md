# A cheaper panel at 2× or 1×

Backboardd composites every frame in software at 1170 × 2532. During a restored Back navigation it used about 0.6 wall CPU-seconds per delivered frame. [Back navigation](../../../evidence/launchd/first-boot/reopen-general.ndjson) This candidate keeps the iPhone14,7 panel's 390 × 844 points, physical size and normalized touch coordinates. It renders 780 × 1688 pixels at `--panel-scale 2`, which is 44% of the native pixel count. At `--panel-scale 1` it renders 390 × 844, which is 11%.

## What the candidate changes

[display-scale.patch](display-scale.patch) applies to iDroid `af4437796e318682e0c789e52fd98a85ca2c5f87` after the runtime's existing patch stack. When `--panel-scale` is 1 or 2, ikernel changes the following:

| Source | Native value | ×2 | ×1 |
|---|---:|---:|---:|
| `IODeviceTree:/chosen` `display-scale` (MobileGestalt `main-screen-scale`) | 3 | 2 | 1 |
| `IODeviceTree:/product` `artwork-scale-factor` | 3 | 2 | 1 |
| `IODeviceTree:/product` `display-corner-radius` (pixels, scale) | 142, 3 | 95, 2 | 47, 1 |
| `IODeviceTree:/arm-io/disp0` `dot-pitch` | 460 | 307 | 153 |
| IOMobileFramebuffer `GetDisplaySize` | 1170 × 2532 | 780 × 1688 | 390 × 844 |
| IOMobileFramebuffer `GetDotPitch` | 460 | 307 | 153 |
| MobileGestalt answer cache in `…/containers/Shared/SystemGroup/…/` | `com.apple.MobileGestalt.plist` | `….scale2.plist` | `….scale1.plist` |

`GetDisplayArea`, the 2 mm edge-swipe rim and `artwork-device-subtype` (2532) keep their native values. Without the flag, or with `--panel-scale 3`, nothing changes. The browser panel already passes `?panelScale=N` as `--panel-scale N`, and its saved-session pin includes the scale.

The firmware's `DeviceTree.d27ap.im4p` states the scale in four places. The [earlier experiment](../../launchd/kwemu-fp16/panel-scale.patch) changed only `chosen/display-scale` and the framebuffer size. It also reused Data whose MobileGestalt cache had been written at scale 3. Icons and dock controls then overlapped. Either cause could explain that result. Neither has been isolated. The candidate gives each scale its own MobileGestalt cache file. Switching scales therefore leaves the installed Data's scale-3 cache untouched, and switching back reuses it.

## Offline results

The candidate was rebuilt with NDK 29.0.14206865. The rebuilt stack without this patch matched the deployed `unios-af443779-proc-watch` byte for byte in `.text` (701,172 bytes).

[check-registry.sh](test/check-registry.sh) runs a freestanding Mach-O under native AArch64 Linux in Docker. It reads the properties through IOKit MIG 205, 2809 and 2812 from a registry that `fwprep registry` built from the firmware DeviceTree.

| ikernel | Option | display-scale | artwork-scale-factor | display-corner-radius | dot-pitch |
|---|---|---:|---:|---|---:|
| Stock stack | none | 3 | 3 | 142 3 | 460 |
| Stock stack | `--panel-scale N` | usage error, exit 2 | | | |
| Candidate | none or 3 | 3 | 3 | 142 3 | 460 |
| Candidate | 2 | 2 | 2 | 95 2 | 307 |
| Candidate | 1 | 1 | 1 | 47 1 | 153 |

[gestalt-path.cpp](test/gestalt-path.cpp) links the patched `kernel/path.cpp` on the host. It checks that the cache file maps to a scale-specific host file, including through the firmware's `/var` symbolic link. It also checks that temporary files beside it and same-named files elsewhere keep their paths. All six cases passed.

The offline checks did not cover IOMobileFramebuffer user-client calls, MobileGestalt regenerating its cache, SpringBoard layout, CoreUI asset selection, or rendering cost.

## Reproduce the build

```sh
set -e
IDROID=/tmp/unios-display-src
test ! -e "$IDROID"
git clone https://github.com/tiann/iDroid "$IDROID"
git -C "$IDROID" checkout af4437796e318682e0c789e52fd98a85ca2c5f87
L=experiments/launchd
for p in $L/fp16.patch $L/termination-log.patch $L/kwemu-scanout/scanout.patch \
  $L/extra-render-op/scvtf.patch $L/first-boot/parallel/proc-watch.patch \
  experiments/latency/display/display-scale.patch; do git -C "$IDROID" apply "$PWD/$p"; done
NDK="$HOME/Library/Android/sdk/ndk/29.0.14206865"
cmake -S "$IDROID" -B "$IDROID-build" -G 'Unix Makefiles' -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake" \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-33
cmake --build "$IDROID-build" --target ikernel -j8
```

The local build is at `build/unios-af443779-display`. It is not tracked by git. Its SHA-256 is `316b8cb4207ce35c69a5dec54f86dc4551d57bfc0fa9fc9b091e21acdc20dbcd`, and the patch's SHA-256 is `d98cdd986004ba6f98f49474c97f244c853c6baaf8c7491d3c885d8f9384e173`. Debug paths make rebuilt bytes differ.

To repeat the registry check, build `registry.bin` from your own DeviceTree with `fwprep registry DeviceTree.d27ap.im4p registry.bin`, using iDroid's `tools/fwprep` and Go 1.26. Then run this:

```sh
NDKBIN="$NDK/toolchains/llvm/prebuilt/darwin-x86_64/bin" \
  experiments/latency/display/test/check-registry.sh "$NEW_WORK_DIR" "$IKERNEL" "$REGISTRY_BIN"
```

## Live trial

The trial uses the prepared six-vCPU installation through new origins and new Chrome profiles. Running profiles and saved sessions stay untouched. Each arm boots new processes from disk. A RAM checkpoint cannot change the scale, because the running processes already hold scale-3 answers. Run the arms one at a time on an otherwise idle Mac. Check that the ports are free first.

```sh
R="$HOME/Downloads/UniOS/iPhone14,7_24B156/browser-f0847dce"
K=experiments/latency/display/build/unios-af443779-display
for port in 18381 18382; do ! lsof -nP -iTCP:$port -sTCP:LISTEN || exit 1; done
# Candidate server (control: PORT=18382, same command)
DISK_ORIGIN_DEV=16777231 RAM_MIB=2560 PORT=18381 node experiments/boot-ui/serve.mjs \
  "$R/sdk-first-touch-e33fa0c" artifacts/fp16-kernel.wasm.gz "$R/base.cpio" "$K" \
  "$R/installed-six-local-32bd1195"
```

In another terminal, set `PLAYWRIGHT_MODULE` and `CHROMIUM`. Use the scale-3 references in `$R/proof`, `repeat-springboard.png`, `repeat-settings.png` and `general.png`. The classifier downsamples every frame to 240 × 520, so these references work at every scale. The profile and frame directories must not exist yet.

```sh
for arm in 2:18381 3:18382; do
  scale=${arm%%:*} port=${arm##*:}
  test ! -e "$LAB/profile-$scale" && test ! -e "$LAB/frames-$scale" || exit 1
  MEASURE_BOOT_MINUTES=15 MEASURE_PRESS_MS=80 node experiments/launchd/settings-timing/measure.mjs \
    "http://127.0.0.1:$port/?suspend=1&sharedPanel=1&diagnostics=1&cpus=6&adaptiveClock=1&panelScale=$scale" \
    "$LAB/profile-$scale" "$R/proof" "$LAB/frames-$scale" > "$LAB/scale-$scale.ndjson"
done
```

Stop each server after its run. `diagnostics=1` passes `--log load`, so the candidate's boot log records one `IOKit registry: … for panel scale 2` line for each changed property. For later latency runs, save General in each arm, then restore copies of the closed profile with `MEASURE_FROM_SAVE=1` and the same URL. Use the per-frame observer in [../observe.mjs](../observe.mjs) when it is available. The polling harness has about 1 s resolution.

## Acceptance

Layout gate, scale 2 arm. The control arm must also pass, so a failure can be attributed to the scale:

1. The panel reports 780 × 1688 and the boot log contains the four registry lines.
2. Home passes the classifier on two consecutive samples (`home < 22`, `search > .65`). Settings and General pass after taps at the same normalized coordinates as the control.
3. Saved frames show no overlapping icons or dock controls, and Settings rows and the status bar sit where the scale-3 frames show them. This is checked by viewing them side by side.
4. Neither the `push_surface` assertion nor a RunningBoard termination appears. SpringBoard and backboardd keep their PIDs from Home to General.

Latency gate. Compare restored sessions of both arms with the same clock setting and three trials each:

1. Pointer-up to the first matching Settings frame after Back, and to the first General frame after the row tap.
2. backboardd user plus system ticks over each transition.
3. Pass when the median of both transitions and the median of backboardd ticks each drop by at least 40% against scale 3, and the layout gate holds.

If scale 2 fails the layout gate, rerun it with `artwork-scale-factor` and `display-corner-radius` left at native values. That separates the MobileGestalt display scale from the artwork scale. Try scale 1 only after scale 2 passes. Some system assets may exist only at @2x or @3x.

## Known costs and open questions

- With a new artwork scale, the first boot may render and cache new icon variants. IconServices was the busiest process late in the original first boot. The first Home from the prepared disk may therefore take longer than 1 min 42 s.
- Launch snapshots and other caches written at scale 3 remain in Data. Whether FrontBoard reuses or regenerates them at scale 2 is unverified.
- `artwork-device-subtype` stays 2532. Apple uses it to choose device-class resources, and whether any framework divides it by the new scale is unverified.
- The MobileGestalt cache name and its SystemGroup location come from earlier iOS releases. The redirect matches the file name under any `containers/Shared/SystemGroup` directory. This is unverified on 24B156.

## 8-bit sRGB panel (`--panel-srgb`)

[display-srgb.patch](display-srgb.patch) adds an opt-in `--panel-srgb` flag to ikernel. It applies after the hosted stack (display-scale.patch included) and after [../hid/hid-wake.patch](../hid/hid-wake.patch), and it also applies cleanly without hid-wake.patch. Its goal is that the panel no longer advertises wide color, so QuartzCore and backboardd keep 8-bit sRGB buffers instead of 10-bit or extended-range ones. With `--panel-srgb`, ikernel changes the registry as it loads it:

| Source | Native | `--panel-srgb` |
|---|---|---|
| Any `product` or `disp0` data property whose key contains `gamut` (`artwork-display-gamut`, MobileGestalt's `ArtworkDisplayGamut`) | `P3` (with or without NUL) | `sRGB` (same form) |
| Any `disp0` u32 property whose key contains `bpc` or `bit-depth` | 10 | 8 |
| MobileGestalt answer cache | `com.apple.MobileGestalt.plist` or `….scaleN.plist` | `….srgb.plist` or `….scaleN.srgb.plist` |

Values of any other form stay native. `--log load` prints `IOKit registry: <node>/<key> for an 8-bit sRGB panel` for each changed property. Without the flag, nothing changes, and the `--panel-scale` cache names are as before. The new cache name keeps answers written for a P3 panel out of sRGB boots.

The key names come from public device-tree dumps of other iPhones, not from this firmware. Slimbook has no iPhone14,7 DeviceTree. The first real-firmware boot must show which `IOKit registry: … 8-bit sRGB` lines appear. If none appear, the flag has no effect on that firmware, and the property QuartzCore reads must be found from the DeviceTree, for example with `fwprep registry` and `test/registry-probe.c`.

[test/check-srgb.sh](test/check-srgb.sh) `IDROID_SRC` copies `srgb_panel_properties`, the `Value` and `Node` types and `set_mobilegestalt_variant` out of the tree before and after the patch, then builds [test/srgb-props.cpp](test/srgb-props.cpp) on the host. The tree without the patch fails because the function is missing. The patched tree passes 14 checks: the default leaves `product` and `disp0` unchanged, each override applies, values other than P3 or 10 and other nodes stay untouched, and the four cache names come out right. The patched ikernel lists `[--panel-srgb]` in its usage under Unkernel (see [../hid/README.md](../hid/README.md#build-and-boot-on-slimbook)).

Acceptance on real firmware: boot with `--panel-srgb` and `--log load`, and check that at least one registry line appears. Check that the scanout IOSurfaces backboardd swaps report pixel format `BGRA` (`0x42475241`) rather than a 10-bit format (`w30r`, `l10r`). Then run the latency gate above against the same arm without the flag.
