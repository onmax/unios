# Running UniOS on a website

Cloudflare Workers Static Assets serves the UniOS page, JavaScript SDK, Linux kernel, base initramfs and ikernel. The browser runs Linux and the iOS userspace. A service worker answers disk Range requests from browser storage or a visitor-selected directory. Each installation gets a private writable overlay. The public asset directory has no firmware or saved device state. A Worker serves the prepared disk from R2.

## Open an installation

Use desktop Chromium with WebAssembly threads, service workers and cross-origin isolation. Tests used Chrome 158 on an M2 Pro with six guest vCPUs and 2.5 GiB of guest RAM.

1. Open the site. It mounts the prepared UniOS disk from `/disk/` and boots without any selection. The service worker downloads the disk chunks it needs and keeps them in the Cache API, so later visits read them locally.
2. Leave the tab open through the first boot. The page checks the SpringBoard startup notification and the live Home icon grid before it flushes the guest disk and records readiness. Guest writes go to a private overlay in this browser profile.
3. **Save disk** flushes guest writes. **Suspend** also saves guest RAM so the next opening can resume the same session. **Erase** deletes the overlay and saved session. Changing CPUs, memory or resolution saves the disk and restarts iOS.

On the default iPhone14,7 / 24B156 Home and light-mode Settings layout, open the page with `?warmSetup=1` to prepare a warm checkpoint. This disables asynchronous Core Animation layers by default to avoid the QuartzCore assertion on return to Home. After Home is ready, UniOS opens Settings, visits General, goes back and returns to Home. Wait for **Resume** before leaving. The saved session retains Settings and reopens at full guest speed from the same origin and browser profile. Reopen with the same boot options.

**Use your own** opens the earlier picker for a prepared chunk directory or an ext4 disk. Direct folder mounting avoids a second multi-gigabyte copy. Chrome can ask for the folder again after a restart. Use a real-file directory. On macOS, if a local prepared directory refers to base chunks with symlinks, make a private materialized copy before selecting it.

## Publish the disk

The Worker in `worker.mjs` serves `/disk/<id>/` from the R2 bucket `unios-disk`. Everything else comes from static assets. Pack a prepared chunk directory into 64 MiB objects, then upload them. Packing writes `.build/disk/<id>/` and `.build/disk/latest.json`. The next hosted build puts that disk in `runtime.json`.

```sh
pnpm exec wrangler r2 bucket create unios-disk
pnpm pack:disk "$PREPARED_DIRECTORY"
pnpm upload:disk
```

Use `pnpm upload:disk --local` with `wrangler dev` to test against local R2 storage.

## Build for unios.run

Use Node 24, pnpm and the local runtime files from the tested installation. Supply the directory containing `base.cpio` and `sdk-first-touch-e33fa0c/`. The builder copies named runtime files only. It also checks the upstream archives in `.build/open-sources/` or `UNIOS_SOURCE_CACHE`. On a fresh checkout, run `node experiments/hosted/source-package.mjs --inputs` for their filenames, download URLs and SHA-256 hashes. The prebuilt bundle below can be used without this cache.

```sh
pnpm install --frozen-lockfile
pnpm build:hosted "$UNIOS_RUNTIME"
pnpm check:hosted
```

The static output is `.build/site/`. The Worker configuration uses the custom domain `unios.run` with public preview URLs disabled. To publish, the owner must activate the domain's Cloudflare zone, authenticate Wrangler for that account, and run `pnpm deploy:hosted`. `_headers` sets COOP and COEP for the page and worker scripts. Use the same HTTPS origin on subsequent visits. [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [Static asset headers](https://developers.cloudflare.com/workers/static-assets/headers/)

For a private latency trial, set `UNIOS_IKERNEL` to a candidate `ikernel` and `UNIOS_KERNEL` to a candidate `kernel.wasm`. Either can be raw or gzip, and either can be left unset to keep the release file. [build-ikernel.sh](../latency/kernel-build/build-ikernel.sh) and [build-jitbias.sh](../latency/kernel-build/build-jitbias.sh) produce them.

```sh
UNIOS_KERNEL="$CACHE/out/kernel-jitbias.wasm" UNIOS_IKERNEL="$CACHE/out/ikernel-r3" \
  pnpm build:hosted "$UNIOS_RUNTIME"
```

The candidate goes to `.build/latency-site/`, without the source package or `hosted-assets.json`, so `pnpm check:hosted` and `deploy:hosted` never see it. Serve it on loopback with the headers in `_headers`. Both files are hashed into `buildId`, so a saved session from another runtime is not resumed. `runtime.json` sets `hidWake: true` when `UNIOS_IKERNEL` is set, because the stock ikernel disconnects on an `IDWK` packet. `UNIOS_HID_WAKE=0` turns it off for an ikernel built without hid-wake.patch. The stock build emits `hidWake: false`. [M2 Pro acceptance runbook](../latency/ACCEPTANCE.md)

## Deploy the tested build

Extract the [tested bundle](../../artifacts/unios-cloudflare.zip) into an empty directory. Keep the included `.build/site/` directory beside `wrangler.jsonc`. Run the following from that directory once the Cloudflare zone is active. To package a new build, run `pnpm package:hosted` after verification.

```sh
pnpm dlx wrangler@4.170.0 deploy --dry-run
pnpm dlx wrangler@4.170.0 deploy
```

## Performance

The current release uses a 1.24 MiB iDroid executable and corrects a missed wake in kqueue. On an M2 Pro, an empty Chromium profile opening a locally prepared disk reached visible Home in **112.92 s** over loopback HTTPS. First Settings → General took **6.22 s** from finger release, and Back took **3.62 s**. This measures a cold browser boot with initialized iOS Data. Setup on an empty Data volume takes longer. Saved RAM sessions are pinned to their build. Use the original build to reopen an older session, or boot from the saved disk on the new build. [Release measurements](../../evidence/hosted/interpreter/hosted-release.ndjson) · [JIT comparison](../latency/interpreter/README.md)

Chrome loaded the release bundle through local HTTPS using Wrangler. The test began with an empty browser profile and a private disk whose iOS Data had already been initialized. It used the 780 × 1688 software framebuffer, six vCPUs and an M2 Pro. The guest retained its 390 × 844 point layout. A release test reached visible Home in **137.53 s** and completed the first disk flush at **141.20 s**. An independent run with the same panel size reached Home and flushed at 121.02 s. These times exclude obtaining firmware and initializing a new iOS Data volume. [Release trace](../../evidence/hosted/cloudflare-local.ndjson) · [Blank Data comparisons](../launchd/first-boot/README.md)

| Trusted tap | Time to matching guest framebuffer in release test |
|---|---:|
| Home to Settings, first launch | 20.56 s |
| Settings to General, first visit | 10.56 s |
| General back to Settings | 3.95 s |

A restored General session showed its screen in 8.78 s. At full guest clock speed, two warm Back taps took 3.66 and 3.40 s. Two warm General taps took 5.21 and 5.10 s. Lowering the scheduling priority of IconServices and PerfPowerServices produced mixed results. The default retains their normal priorities. The one-second navigation target remains open. [Restored session](../../evidence/hosted/warm.ndjson) · [Scheduling comparison](../../evidence/hosted/priority-control.ndjson) · [Touch observer and other controls](../latency/README.md)

To reproduce the release check, serve the bundle over isolated loopback HTTPS and supply three private framebuffer references named `home.png`, `settings.png` and `general.png`. Use a new profile directory. A local certificate can be trusted via the `TEST_CERT_SPKI` environment variable.

```sh
node experiments/hosted/check-firmware.mjs "$HTTPS_URL" "$NEW_PROFILE" "$PREPARED_DIRECTORY" "$REFERENCE_DIRECTORY"
```

Add `--gate-ms 3000` or set `GATE_MS=3000` to fail this cold-boot check when a tap takes longer than the given limit from pointer-down to its destination. Each tap also prints `firstResponseMs` from pointer-up to the first frame classified outside the source screen.

### M2 Pro navigation gate

On the M2 Pro, serve the candidate runtime on a private loopback origin. Use `?warmSetup=1&disableAsyncCa=1&jitBias=1&panelSrgb=1` with the patched iDroid and Linux/kwemu runtime. With the prepared 24B156 disk, wait for the warm checkpoint and resume it. Open Settings → General, click **Suspend**, wait for **Resume** and close the dedicated Chrome profile. Use the same URL, runtime and panel options for the benchmark. The reference directory must contain private native framebuffer exports named `settings.png` and `general.png`.

```sh
TEST_CERT_SPKI="$CERT_PIN" CHROMIUM="$CHROME" \
  node experiments/latency/tapbench.mjs "$PANEL_URL" "$CLOSED_GENERAL_PROFILE" "$REFERENCE_DIRECTORY" \
  --disk-folder "$PREPARED_DIRECTORY" --max-ms 3000
```

Omit `--disk-folder` for the local boot panel or a hosted profile with a private browser copy of the disk. The runner clones the closed profile's storage, verifies that General was restored and that the guest confirms a 1× clock, then interleaves ten Back and ten General taps in the same VM. It prints first-response and destination times from pointer-down and pointer-up. A destination counts from the first frame that remains matched for 250 ms. A response that starts before release has a negative pointer-up time. The gate requires every tap to reach its destination within 3,000 ms of pointer-down and zero misses.

Two copies of the same saved General session tested main-thread scheduling. With the normal six-CPU mask, four actions took 3.84–5.45 s. Fixing the Preferences main thread to its current vCPU made Back take 7.01 s and General missed its 35 s deadline. Across the four completed control taps, all vCPUs together spent 112–554 ms compiling new modules. The largest measured per-frame copy plus acknowledgement was 1.22 ms. Those figures cover instrumented windows, including samples taken before and after each tap. They do not assign the other seconds to any one guest component. [CPU and scanout samples](../../evidence/hosted/vcpu-placement.ndjson)

Chrome's own worker profiler captured another warm Back and General at 4.06 s and 5.13 s. On profiles containing the guest kernel, the most common leaf names were generated Wasm function 0, the Linux user-mode loop and the kernel's idle entry. The capture also sampled ARM SIMD arithmetic and floating-point conversion. A sample in the idle entry can represent a worker parked in an atomic wait. These counts describe the recording window, which includes waits between inputs. They cannot establish how much time any one instruction adds to a tap. [Host worker profile](../../evidence/hosted/worker-profile.json) · [Guest CPU attribution](../latency/first-general-profile.json)

The separate Linux graphics probe drew a triangle through Chrome's hardware WebGPU adapter and verified six pixels. Unkernel's Vulkan driver reported API 1.2.314 with buffer device addresses, descriptor indexing and shaderInt64 unavailable. The current Metal translator requires features the driver does not expose. Software rendering remains the hosted default. [GPU feature query and actual pixel readback](../latency/graphics/README.md)

[Guest HID, Preferences and framebuffer timings from the hosted tap replay](../latency/tap-trace/README.md)
