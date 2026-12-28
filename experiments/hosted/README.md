# Running UniOS on a website

Cloudflare Workers Static Assets serves the UniOS page, JavaScript SDK, Linux kernel, base initramfs and ikernel. The browser runs Linux and the iOS userspace. A service worker answers disk Range requests from browser storage or a visitor-selected directory. Each installation gets a private writable overlay. The public asset directory has no firmware or saved device state. A Worker serves the prepared disk, and optionally a saved Home session, from R2.

## Open an installation

Use desktop Chromium with WebAssembly threads, service workers and cross-origin isolation. Tests used Chrome 158 on an M2 Pro with six guest vCPUs and 2.5 GiB of guest RAM.

1. Open the site. It mounts the prepared UniOS disk from `/disk/` and boots without any selection. The service worker downloads the disk chunks it needs and keeps them in the Cache API, so later visits read them locally.
2. Leave the tab open through the first boot. The page checks the SpringBoard startup notification and the live Home icon grid before it flushes the guest disk and records readiness. Guest writes go to a private overlay in this browser profile.
3. **Save disk** flushes guest writes. **Suspend** also saves guest RAM so the next opening can resume the same session. **Erase** deletes the overlay and saved session. Changing CPUs, memory or resolution saves the disk and restarts iOS.

**Use your own** opens the earlier picker for a prepared chunk directory or an ext4 disk. Direct folder mounting avoids a second multi-gigabyte copy. Chrome can ask for the folder again after a restart. Use a real-file directory. On macOS, if a local prepared directory refers to base chunks with symlinks, make a private materialized copy before selecting it.

## Publish the disk

The Worker in `worker.mjs` serves `/disk/<id>/<layout>/` from the R2 bucket `unios-disk`. Everything else comes from static assets. Packing recompresses each 1 MiB chunk with Zstandard level 19, drops chunks that are all zeros, and writes 64 MiB objects to `.build/disk/<id>/<layout>/`. It records the disk in `.build/disk/latest.json`, and the next hosted build puts that disk in `runtime.json`. The disk id covers the chunk contents, so saved changes and cached chunks survive a new layout. The service worker decodes chunks with the vendored zstddec WebAssembly decoder in `disk-zstd.mjs`.

A first boot reads about 4,700 chunks. Packing with a boot order stores those chunks first, in the order iOS reads them. The page fetches them in ranges that grow to 16 MiB while iOS follows that order, and keeps one range ahead, so a first visit makes a few hundred disk requests instead of thousands. Every downloaded chunk stays in the browser's Cache Storage, and the page asks for persistent storage, so later visits read the disk without network requests. Record the order from a fresh boot of any packed layout, then pack again with it.

```sh
pnpm exec wrangler r2 bucket create unios-disk
pnpm pack:disk "$PREPARED_DIRECTORY"
pnpm upload:disk --local
pnpm build:hosted "$UNIOS_RUNTIME" && pnpm exec wrangler dev --local
pnpm trace:disk http://127.0.0.1:8787/ .build/disk/boot-order.json
pnpm pack:disk "$PREPARED_DIRECTORY" .build/disk/boot-order.json
pnpm upload:disk
```

Run `wrangler dev` in a separate terminal. `trace:disk` boots iOS in a new headless Chrome profile and writes the chunk numbers in first-read order. Add `--returning` to boot a second time from the saved disk and include what that boot reads. `pack:disk` accepts several order files and merges them, keeping each new chunk next to the chunk read before it.

The bucket keeps a list of uploaded disks in `disks.json`. `pnpm deploy:hosted` deploys the site, then deletes every listed disk except the one named by `https://unios.run/runtime.json` and the last packed one in `.build/disk/latest.json`, so R2 holds only the live disk. Run `pnpm prune:disk` to do the cleanup alone. With `--local`, the built `.build/site/runtime.json` stands in for the deployed one. A tab that is open during the deploy keeps working when only the layout changed: when a pack or the index returns 404, its service worker reads `runtime.json`, loads the new layout of the same disk and retries. A new disk id still needs a reload.

## Publish a Home session

A published session lets a first visit skip the boot. It holds the RAM of a clean iOS at Home and the disk blocks that boot wrote. The page downloads it into an empty browser profile and resumes it. A browser that already has a UniOS disk, a missing session or a failed download boots as before.

Saved RAM only runs on the build, disk and default settings that produced it, so make a new session after each new runtime or disk. Boot the built site from any address, then build and deploy again:

```sh
pnpm pack:session http://127.0.0.1:8787/
pnpm upload:session
pnpm build:hosted "$UNIOS_RUNTIME"
```

`pack:session` boots the site in a new headless Chrome profile, waits a minute at Home, makes Linux drop the file pages that apps have mapped, suspends it and writes 64 MiB objects to `.build/disk/`, recompressed with Zstandard level 19. It records the session in `.build/disk/session.json`. The next hosted build adds it to `runtime.json` when its build and disk match, and warns when they do not. `prune:disk` keeps the deployed session and the last packed one. Every visitor resumes the same saved processes, so capture it from a new profile only.

A session captured this way is small, but iOS then reads its own code back from the disk before it can open an app. An experimental stream sends those blocks as one file, in the order iOS asked for them. Record the order on the built site and pack it, then build again. X and Y are the position of an app icon as fractions of the screen. Look at the picture saved beside the JSON: the list is complete only if the app is open there.

```sh
pnpm trace:stream http://127.0.0.1:8787/ order.json 0.615 0.698
pnpm pack:stream order.json
pnpm build:hosted "$UNIOS_RUNTIME"
```

`order.json` holds block numbers only. The packed stream holds disk data, so keep it out of the repository. `upload:session` does not upload it yet and the Worker does not serve it, so it only works on a local server that serves `.build/disk/` under `/disk/`.

## Build for unios.run

Use Node 24, pnpm and the local runtime files from the tested installation. Supply the directory containing `base.cpio` and `sdk-first-touch-e33fa0c/`. The builder copies named runtime files only. It also checks the upstream archives in `.build/open-sources/` or `UNIOS_SOURCE_CACHE`. On a fresh checkout, run `node experiments/hosted/source-package.mjs --inputs` for their filenames, download URLs and SHA-256 hashes. The prebuilt bundle below can be used without this cache.

```sh
pnpm install --frozen-lockfile
pnpm build:hosted "$UNIOS_RUNTIME"
pnpm check:hosted
```

The static output is `.build/site/`. The Worker configuration uses the custom domain `unios.run` with public preview URLs disabled. To publish, the owner must activate the domain's Cloudflare zone, authenticate Wrangler for that account, and run `pnpm deploy:hosted`. `_headers` sets COOP and COEP for the page and worker scripts. Use the same HTTPS origin on subsequent visits. [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [Static asset headers](https://developers.cloudflare.com/workers/static-assets/headers/)

## Deploy the tested build

Extract the [tested bundle](../../artifacts/unios-cloudflare.zip) into an empty directory. Keep the included `.build/site/` directory beside `wrangler.jsonc`. Run the following from that directory once the Cloudflare zone is active. To package a new build, run `pnpm package:hosted` after verification.

```sh
pnpm dlx wrangler@4.170.0 deploy --dry-run
pnpm dlx wrangler@4.170.0 deploy
```

## Performance

The hosted build uses the [ABI 7 kernel with a 1,024-set instruction TLB](../latency/compiler/guest-next/README.md#matched-guest-results). In the 100-tap cold run, Home took 82.21 s, Settings opened in 11.42 s and median navigation took 2.54 s. The same guest restored in 3.11 s. Older RAM checkpoints require their original kernel. The writable disk keeps its existing identity.

### Earlier measurements

The CPU renderer uses synchronous Core Animation layers. Two fresh runs returned to SpringBoard and reopened Settings with the original processes. [First run](../../evidence/interactive/sync-home-a.json) · [Second run](../../evidence/interactive/sync-home-b.json)

The hosted kernel also exposes the upstream AppleSMC endpoint. Two independent boots reached Home in 101.18 s and 99.17 s. [Power service measurements](../latency/startup/README.md)

The hosted kernel uses the A15 Mach timebase and handles directed pthread condition signals. Two fresh Chromium processes restored General in 2.53 s and 2.95 s. They completed 8/8 and 100/100 alternating Back/General taps. In the 100-tap run, median navigation took 3.95 s and p95 took 5.82 s. [iDroid measurements](../latency/input-delivery/README.md) · [100-tap run](../../evidence/interactive/directed-100.json)

The previous release corrected a missed wake in kqueue. On an M2 Pro, an empty Chromium profile opening a locally prepared disk reached visible Home in **112.92 s** over loopback HTTPS. First Settings → General took **6.22 s** from finger release, and Back took **3.62 s**. This measures a cold browser boot with initialized iOS Data. Setup on an empty Data volume takes longer. Saved RAM sessions are pinned to their build. Use the original build to reopen an older session, or boot from the saved disk on the new build. [Release measurements](../../evidence/hosted/interpreter/hosted-release.ndjson) · [JIT comparison](../latency/interpreter/README.md)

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

Two copies of the same saved General session tested main-thread scheduling. With the normal six-CPU mask, four actions took 3.84–5.45 s. Fixing the Preferences main thread to its current vCPU made Back take 7.01 s and General missed its 35 s deadline. Across the four completed control taps, all vCPUs together spent 112–554 ms compiling new modules. The largest measured per-frame copy plus acknowledgement was 1.22 ms. Those figures cover instrumented windows, including samples taken before and after each tap. They do not assign the other seconds to any one guest component. [CPU and scanout samples](../../evidence/hosted/vcpu-placement.ndjson)

Chrome's own worker profiler captured another warm Back and General at 4.06 s and 5.13 s. On profiles containing the guest kernel, the most common leaf names were generated Wasm function 0, the Linux user-mode loop and the kernel's idle entry. The capture also sampled ARM SIMD arithmetic and floating-point conversion. A sample in the idle entry can represent a worker parked in an atomic wait. These counts describe the recording window, which includes waits between inputs. They cannot establish how much time any one instruction adds to a tap. [Host worker profile](../../evidence/hosted/worker-profile.json) · [Guest CPU attribution](../latency/first-general-profile.json)

The separate Linux graphics probe drew a triangle through Chrome's hardware WebGPU adapter and verified six pixels. Unkernel's Vulkan driver reported API 1.2.314 with buffer device addresses, descriptor indexing and shaderInt64 unavailable. The current Metal translator requires features the driver does not expose. Software rendering remains the hosted default. [GPU feature query and actual pixel readback](../latency/graphics/README.md)

[Guest HID, Preferences and framebuffer timings from the hosted tap replay](../latency/tap-trace/README.md)
