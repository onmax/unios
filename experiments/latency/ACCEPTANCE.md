# M2 Pro latency acceptance

This runbook decides whether the latency stack brings Settings → General and Back under 3 s on real firmware. Slimbook has verified every part that runs without firmware. Results from this gate are recorded on the M2 Pro, with the prepared 24B156 disk, six vCPUs, 2,560 MiB of guest RAM and Chrome. Close other heavy applications first.

The gate passes when the full candidate arm has **zero misses and every tap within 3,000 ms of pointer-down** over ten Back and ten General taps, and the fallback is not needed.

## 1. Build the candidate runtime

Run from the repository root. `CACHE` holds the build inputs listed in [kernel-build/README.md](kernel-build/README.md). `RUNTIME` holds `base.cpio` and `sdk-first-touch-e33fa0c/`. `IDROID` is an unpatched iDroid `af443779` tree, such as `runtime-sources/upstream/idroid` from the hosted source package. On macOS, `NDK` is usually `~/Library/Android/sdk/ndk/29.0.14206865`.

```sh
export CACHE=/path/to/unios-build-cache RUNTIME=/path/to/runtime NDK=/path/to/ndk-29.0.14206865 IDROID=/path/to/idroid
docker build -t unios-kernel-build:local experiments/latency/kernel-build
JOBS=4 experiments/latency/kernel-build/build-tip.sh "$CACHE"        # $CACHE/out/kernel-tip.wasm, and wasm-ld for the next step
JOBS=4 experiments/latency/kernel-build/build-jitbias.sh "$CACHE"    # $CACHE/out/kernel-jitbias.wasm
experiments/latency/kernel-build/build-ikernel.sh "$IDROID" "$NDK" "$CACHE/out/ikernel-r3"
```

`build-ikernel.sh` applies the seven hosted patches, then `hid-wake.patch`, `display-srgb.patch` and `ikernel-jit-bias.patch`. On Slimbook it produced 1,303,312 bytes with SHA-256 `4574641b…20cfa4`. A macOS build can differ in bytes because of build paths. Check that it boots before using it on firmware. `UNKERNEL_NODE` is `dist/node.mjs` from `$CACHE/tarballs/unkernel-0.3.0-261208-e33fa0c.tgz`, and `FIXTURE` is the freestanding fixture root from [hid/README.md](hid/README.md#build-and-boot-on-slimbook).

```sh
node experiments/latency/hid/boot-smoke.mjs "$UNKERNEL_NODE" \
  "$CACHE/out/kernel-jitbias.wasm" "$RUNTIME/base.cpio" "$CACHE/out/ikernel-r3" "$FIXTURE" \
  --jit-bias --panel-srgb --guest-env CA_DISABLE_ASYNCHRONOUS=1   # ends with BOOT OK
```

Each arm gets its own site directory. A candidate build always writes `.build/latency-site/` and never touches the deployable `.build/site/`, so copy it after each build:

```sh
ARMS=$PWD/.build/arms; mkdir -p "$ARMS"
pnpm build:hosted "$RUNTIME" && cp -R .build/site "$ARMS/control"
for k in tip jitbias; do
  UNIOS_KERNEL="$CACHE/out/kernel-$k.wasm" pnpm build:hosted "$RUNTIME" && rm -rf "$ARMS/kernel-$k" && cp -R .build/latency-site "$ARMS/kernel-$k"
done
UNIOS_KERNEL="$CACHE/out/kernel-jitbias.wasm" UNIOS_IKERNEL="$CACHE/out/ikernel-r3" pnpm build:hosted "$RUNTIME" \
  && rm -rf "$ARMS/candidate" && cp -R .build/latency-site "$ARMS/candidate"
grep -h hidWake "$ARMS"/*/runtime.json   # control and kernel-*: false, candidate: true
```

The release `kernel.wasm` in `control` is the pinned kernel for the kernel-only comparison. Serve each directory on isolated loopback HTTPS with the headers in its `_headers`, as in the [hosted release check](../hosted/README.md#performance). Use a fixed port per arm, because the origin owns the saved disk overlay and session.

## 2. Prepare the disk and warm sessions

Daemon pruning is optional. Use it on a copy of the prepared Data volume, never on the original. [daemons/README.md](daemons/README.md) explains the guards and the restore path.

```sh
node experiments/latency/daemons/prune-daemons.mjs --dry-run --data "$DATA_COPY"
node experiments/latency/daemons/prune-daemons.mjs --apply   --data "$DATA_COPY"   # PerfPowerServices, bluetoothd, heard
```

Make one closed Chrome profile per arm with General on screen at a 1× clock. Open the arm's URL with a new profile and the prepared disk:

| Arm | Site | URL query |
|---|---|---|
| A. Control | `control` | `?panelScale=2&diagnostics=quiet` |
| B. Kernel only | `control`, `kernel-tip`, `kernel-jitbias` | `?panelScale=2&diagnostics=quiet` |
| C. Full candidate | `candidate` on the pruned copy | `?panelScale=2&panelSrgb=1&jitBias=1&disableAsyncCa=1&warmSetup=1&diagnostics=quiet` |
| D. Fallback | `candidate` on the pruned copy | `?panelScale=2&jitBias=1&disableAsyncCa=1&warmSetup=1&diagnostics=quiet` |

For A and B, wait for Home, set **Clock** to **Full**, open Settings → General, click **Suspend**, wait for **Resume** and close Chrome. For C and D, `warmSetup=1` visits Settings and General and saves a 1× checkpoint. When **Resume** appears, resume it, open General, then suspend and close Chrome as for A. `jitBias=1` means `fg=0` (stock adaptive threshold for apps and backboardd) and `bg=4294967295` (no new compiles for daemons). The candidate's `runtime.json` enables the HID watchdog through `hidWake: true`.

Before measuring D, check C's screens against the native PNGs. If text or layout differs with `panelSrgb=1`, C fails its visual gate and D becomes the candidate.

## 3. Run the matched arms

Run the arms one after another on an idle machine, alternating the order between two passes (A B C D, then D C B A). Use the same reference PNGs throughout.

```sh
# On macOS without Playwright's bundled headless shell, set CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".
TEST_CERT_SPKI="$CERT_PIN" CHROMIUM="$CHROME" \
  node experiments/latency/tapbench.mjs "https://localhost:$PORT/$QUERY" "$CLOSED_GENERAL_PROFILE" "$REFERENCE_DIRECTORY" \
  --max-ms 3000 | tee "$RESULTS/$ARM-pass$N.ndjson"
```

Add `--disk-folder "$PREPARED_DIRECTORY"` when the profile mounted a folder instead of keeping a private copy. The last line of each run is the summary: misses, and the median, p90 and max of `destinationMs` and `firstResponseMs` from pointer-down and pointer-up. Arm B answers whether the tip and JIT-bias kernels are faster than the pinned kernel. Slimbook's two-vCPU benchmarks could not separate that from host contention ([flatbench/RESULTS.md](flatbench/RESULTS.md)).

## 4. Counters to record per tap

`tapbench.mjs` drives its own Chrome. For the counters, repeat three General and three Back taps by hand in each arm's profile with DevTools open on the page, and run this in the console before and after each tap:

```js
const { inspectExecution } = await import('./boot.mjs');
const { jit } = await inspectExecution();
console.log(JSON.stringify({ compiled: jit.compiled, freed: jit.freed, compileMs: jit.compileMs, refused: jit.refused, live: jit.live, maxLive: jit.maxLive }));
```

Record the deltas of `compiled`, `freed`, `compileMs` and `refused`, plus `live` and `maxLive`. `freed` counts every released slot: overwrites, tenured-ring evictions and cache resets together. Separate nursery resets and tenured evictions only come from a `-Dkwemu-stats` kernel (`stats().kwemuCpus`), which this candidate is not. For the HID watchdog, count `HID watchdog wake #N` lines in the guest log and `hid: wake … K queue(s) signaled` lines with `K > 0` ([hid/README.md](hid/README.md#m2-pro-acceptance-real-firmware)).

For the split between Preferences and backboardd, run the trace build from [tap-trace/README.md](tap-trace/README.md) on the control stack, then `python3 experiments/latency/tap-trace/summarize.py "$TRACE_RESULTS"`. `hid_release_ms` is HID publication, `snapshot_request_ms` is Preferences' `CARenderServerSnapshot` request, and `snapshot_to_destination_ms` covers rendering after it. The trace patch does not apply on top of `hid-wake.patch` (one `kernel/iokit.cpp` hunk), so the candidate has no trace build yet.

## 5. If General still exceeds 3 s

Apply the first row that matches.

| Observation in arm C | Next lever |
|---|---|
| Any miss, or a watchdog wake that rescued a tap | The input path still drops wakeups. Look at the kevent path, keep the watchdog, and fix that before tuning speed. |
| `compiled` per tap in the hundreds or more, with `freed` close to it | The compiled set does not fit kwemu's 9 MiB `kw_cpu`. Make op storage bigger (`KW_CPU_SIZE`, tenured ring) rather than adding slots or lowering thresholds ([jit-bias/RESULTS.md](jit-bias/RESULTS.md#recommendation)). |
| `compileMs` per tap above about 500 ms with few frees | Compile cost, not eviction, dominates. Confirm the checkpoint came from `warmSetup=1`, so General's code was compiled before the suspend. |
| Low JIT counters, and most time before `snapshot_request_ms` | Preferences' main thread is the bottleneck between HID and its snapshot request. Profile that interval with `sampleCpu=1` and the main-thread sampler ([main-thread/README.md](main-thread/README.md)). |
| Low JIT counters, and most time after `snapshot_request_ms` | Rendering and scanout dominate. Compare against D and against `panelScale=1` before anything else. |
| B shows tip or jitbias slower than the pinned kernel | Keep the pinned `kernel.wasm` and rebuild C with only the `ikernel` override. |
