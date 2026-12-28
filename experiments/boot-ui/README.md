# UniOS browser panel

## Initialize your local installation

On macOS, run [setup-ios.command](setup-ios.command) once your private iPhone14,7 / 24B156 firmware and matching Unkernel runtime are ready. The command needs Node.js 24 and Google Chrome. It uses pnpm to install the pinned Playwright driver if needed. Set `CHROMIUM` if Chrome lives outside Applications. Each macOS user prepares their own disk.

Run these commands from the repository root.

```sh
pnpm run setup:ios
experiments/boot-ui/open-prepared.command
```

By default setup reads `~/Downloads/UniOS/iPhone14,7_24B156/browser-f0847dce`. Set `UNIOS_RUNTIME` to use another directory. It must contain the compressed source image `full-nopauth-32bd1195/`, `sdk-first-touch-e33fa0c/`, `base.cpio` and `unios-af443779-proc-watch`. Keep the source image and its backing chunks in place. The initialized disk references unchanged chunks there. [Firmware and runtime inputs](../launchd/first-boot/README.md)

Leave setup running until it prints `Installed disk ready`. Chrome runs headless while iOS registers apps and builds icons. Setup checks the guest startup notification and two Home frames with the same SpringBoard and backboardd processes. It then remounts the firmware volume read-only, flushes it to browser storage, closes Chrome and packs the private disk. An interrupted attempt can be retried with the same command. Running setup again validates and reuses an existing installation.

[Open prepared iOS](open-prepared.command) starts the interactive window. On a new installation it completes setup first. Opening it while setup is running waits for the same disk. New interactive sessions use the hosted iDroid executable, the initialized local disk and port 18373. If another installation uses it, choose an unused port with `UNIOS_PREPARED_PORT` and keep that value for future launches. Chrome stores subsequent writes in the profile for that origin.

`open-ios.command` also opens the prepared disk at the full guest clock. It starts guest apps with synchronous Core Animation layers for the CPU renderer. To reopen a previous six-vCPU local session and its writable Data, use `open-ios.command --legacy-prepared` on its original port (default 18371). Use `open-ios.command --legacy-desktop` for the older eighth-speed desktop checkpoint on port 18359.

On the M2 Pro, setup took 7 min 52 s after the firmware was available. A new Chrome profile booted from the resulting disk and showed Home in 1 min 42 s. Touch input opened Settings at 2 min 7 s and General at 2 min 21 s from navigation. Both runs started new guest processes. [Initialization log](../../evidence/launchd/first-boot/local-setup.log) · [Interactive replay](../../evidence/launchd/first-boot/local-setup-replay.ndjson)

## Start the asset server manually

From the repository root, start the local asset server and open the URL it prints in Chromium.

```sh
node experiments/boot-ui/serve.mjs "$SDK_DIST" "$KERNEL_WASM" "$BASE_CPIO" "$IKERNEL" "$ROOT_EXT4"
```

Use the patched Unkernel Wasm, its matching initramfs and a static AArch64 iDroid ikernel. Supply either an unpartitioned ext4 image or a compressed image directory containing `disk.json`. The latter uses `../launchd/chunk-disk.mjs`.

Linux mounts the image at `/ios`. For a prepared iDroid tree, put `root/sbin/launchd` and `disks/disk0s1` under the image root. The harness selects `/ios/root` when present. It also accepts a flat root containing `sbin/launchd`. For the prepared tree it runs this guest command.

```sh
/tmp/ikernel --root /ios/root --scratch /scratch --panel-port 27042 /sbin/launchd
```

The default is two virtual CPUs, 2048 MiB RAM, zram and JIT. Set `RAM_MIB` to change memory or `PORT` to change the localhost port (default 8080). Keep the tab open for as long as the boot should run. Reloading starts a new VM. Guest writes flushed to the ext4 overlay persist in IndexedDB for the same image, browser profile and origin. Linux scratch lives in the VM.

The page shows guest logs while it waits for iDroid to start its panel. A frame appears when the guest publishes one. Tap or drag the frame to send a touch. Scroll with the mouse wheel or a two-finger trackpad gesture over the screen. Press **Home** for the HID Home key, or click **Save frame as PNG** to download the latest framebuffer at native resolution. When panel power is off, the canvas goes dark and export still saves the last frame.

All execution and panel traffic stay in the tab's VM. The Node process supplies files and ext4 byte ranges. The SDK's `vm.connect(27042)` connects to iDroid through the Linux guest's kwtty loopback connector.

## Reproduce the earlier Settings run on port 18357

On this Mac the private firmware, the prepared full disk, and the matching binaries are under Downloads. To relaunch after stopping the existing local server, use the same origin and Chrome profile to keep the writable Data overlay.

```sh
D="$HOME/Downloads/UniOS/iPhone14,7_24B156/browser-f0847dce"
DISK_ORIGIN_DEV=16777232 RAM_MIB=1536 PORT=18357 node experiments/boot-ui/serve.mjs \
  "$D/sdk-eighth" "$D/clock.wasm" "$D/base.cpio" "$D/ikernel-diag" "$D/full"
```

Open `http://127.0.0.1:18357/?diagnostics=1`. Wait for the app grid, tap Settings, and tap General. Use the panel's Home button to return. The launcher defaults to two virtual CPUs. The SDK used for this run advances the guest clock by one second per eight wall seconds. Allow time for apps to start and the framebuffer to update. [SDK generator and timing tests](../launchd/guest-time/README.md) · [Recorded inputs and frame hashes](../../evidence/launchd/settings-navigation.log)

The private `sdk-quarter` directory also passed the Settings and General test with this disk and RAM size. Select it in the server command for a new run. The optional `refresh` URL parameter passes iDroid's display rate in hertz, from 10 to 240. The guest default is 60. [Matched clock and display tests](../launchd/settings-timing/README.md)

The device number above belongs to this Mac's original installation. After a restart it changed from 16777232 to 16777231. Keeping the original value selects the existing 80,036-block IndexedDB overlay. The server still checks the image inode, size and modification time when deriving its ID. For a new installation, record the original device number reported by `node -e 'console.log(require("node:fs").statSync(process.argv[1]).dev)' "$ROOT_EXT4"`. Use the same value on future starts. [Installed disk fingerprints](../../evidence/launchd/settings-timing/config.txt)

With the patched iDroid executable, append `?sharedPanel=1` to read the full-resolution framebuffer through Unkernel shared memory. Touch, Home and power use the panel connection. The standard TCP panel remains available when the shared channel cannot open. [Transport measurements](../launchd/kwemu-scanout/README.md)

## Controlled panel test

This test links upstream `kernel/hostlink.cpp` to a small scanout producer. Its guest logs touch and Home input and changes a pixel on Home release. Playwright checks wheel and pointer gestures at the guest input sink, exports a PNG, then reloads to verify that a guest disk write survived. [Input transcript](../../evidence/launchd/kwemu-fp16/wheel-panel.log) Booting SpringBoard requires the prepared firmware.

```sh
export CXX="$ANDROID_NDK/toolchains/llvm/prebuilt/$NDK_HOST/bin/aarch64-linux-android33-clang++"
sh experiments/boot-ui/test/build-control.sh "$IDROID_SOURCE" "$WORK"
RAM_MIB=384 PORT=18347 node experiments/boot-ui/serve.mjs \
  "$SDK_DIST" "$KERNEL_WASM" "$BASE_CPIO" "$WORK/panel-control" "$WORK/control.ext4"
```

With Playwright's Chromium installed, run the check in another terminal.

```sh
node experiments/boot-ui/test/check-panel.mjs http://127.0.0.1:18347/ "$WORK/control.png"
```

The fixture build requires `mke2fs`. Set `PLAYWRIGHT_MODULE` to a local `playwright-core/index.mjs` and `CHROMIUM` to a Chromium executable if needed. Use a fresh output directory for fixture builds.

**Save guest changes** asks the VM to sync Linux filesystems and its persistent browser disk. Wait for the confirmation in the boot log before reloading if you want to keep current work. A hard reload can lose writes that Linux or the browser has buffered. Use `?diagnostics=1` for image loads and guest state or `?diagnostics=verbose` to include unimplemented-call traces.

Use `?cpus=4&diagnostics=1` for the four-vCPU test configuration. The default uses two. In the full-system test, the **Search** control on SpringBoard opened the device Spotlight interface. The panel's **Home** button returned to SpringBoard. Private screenshots were captured straight from the guest canvas. [Navigation log and frame hashes](../../evidence/launchd/spotlight-navigation.log)

For app deadline diagnosis apply the optional [termination logging patch](../launchd/termination-log.patch) after the [instruction patch](../launchd/fp16.patch) and rebuild ikernel. With `?diagnostics=1` it records the Darwin sender, target, reason and namespace. Two four-vCPU normal-clock runs of Settings reached device dyld and ended with RunningBoard's scene-creation watchdog code `0x8badf00d`. [Termination reasons](../../evidence/launchd/settings-deadline.log)

### Desktop scrolling

On the restored General page, a pointer drag moved the list 2,005 native pixels. With a mouse wheel, the panel sends several digitizer samples per large delta. The earlier single-move implementation produced identical screenshots for 85 s. With paced samples, the list moved 2,600 pixels by the 20 s observation and settled at 2,663 pixels by 40 s. SpringBoard, backboardd and Preferences kept their PIDs. These measurements used the eighth-speed runtime on this Mac. [Native row coordinates and event logs](../../evidence/launchd/settings-timing/general-scroll.txt)

## Suspend a running session

On the development Mac, [Open iOS](open-ios.command) opens the dedicated Chrome profile `ios-desktop` on port 18359 with the cumulative QuartzCore conversion fixes. Opening the same profile again focuses its existing window. If another local UniOS profile is open, the launcher asks you to suspend and close it first. It checks the disk and runtime fingerprints before opening the panel. It can restart the loopback asset server after a Mac reboot. Chrome executes Linux, ikernel and the iOS processes. The Node process supplies files and byte ranges.

Add `suspend=1` to the panel URL. **Suspend** saves guest memory and the detachable ikernel terminal in this Chrome profile after Unkernel flushes the guest disk. Wait for **Resume** before closing the tab. Open the same URL or click **Resume** to reattach the process and reconnect the display. The saved session uses origin-private storage. Keep the same firmware, runtime binaries, guest clock, memory, CPU count and panel options. A failed save leaves the VM running. If the saved session is incompatible, the panel lets you reopen it with the original settings or explicitly discard it and boot from disk.

The 384 MiB controlled guest restored the same PID and changed pixel at 1170 × 2532, then accepted another Home press over shared memory. The storage test also covered a failed write, an interrupted save, an incompatible configuration and disk persistence. [Panel result](../../evidence/launchd/kwemu-fp16/panel-suspend.log) · [Storage result](../../evidence/launchd/kwemu-fp16/suspend-browser.json)

### Checkpoint format

Suspend writes format version 2. Guest RAM is split into 1 MiB blocks, each compressed as a separate gzip member by a pool of browser workers (one per logical CPU, up to 16). All-zero blocks are omitted. A SHA-256 digest and a table of compressed block lengths end the file. The digest detects a displaced zero block even when the file size and all gzip checks still match. On resume, workers read 8 MiB spans of the file and decompress them in parallel straight into a `SharedArrayBuffer` when the page is cross-origin isolated. Each block keeps its gzip CRC and exact length check, and the table must account for every byte. Version 1 files, a single gzip stream, still restore. Code from before this change cannot read version 2 and offers to discard the session.

On the M2 Pro the 1536 MiB `render-general` checkpoint saved in 3.8 s instead of 24.0 s and loaded in 0.70 s instead of 2.25 s, with byte-identical RAM and a 0.05% larger file. A full-system benchmark was running at the same time. With the real 384 MiB guest, saving dropped from about 1.0 s to 0.2 s, and the time from load to the first reply from the reattached shell went from 0.32–0.42 s to 0.20 s. [Checkpoint timings](../../evidence/launchd/suspend-blocks/render-general-bench.json) · [Guest A/B](../../evidence/launchd/suspend-blocks/vm-ab.ndjson) · [Format checks](../../evidence/launchd/suspend-blocks/codec.json)

The format test needs no guest. It covers shared and ordinary memory, a page without cross-origin isolation, corrupted and truncated files, a tampered table, failed and aborted writes, and version 1 files written by commit `fb43226`. Pass a checkpoint and SDK to also time a real session. The checkpoint is only read.

```sh
node experiments/boot-ui/test/suspend-codec.mjs
WORKERS=1,4,8,12 node experiments/boot-ui/test/suspend-codec.mjs "$PROFILE/Default/File System/000/t/00/00000001" "$SDK_DIST"
```

The boot order test needs no guest either. It checks that the Linux kernel downloads while the saved session is read, and that resuming does not download the initramfs.

```sh
node experiments/boot-ui/test/boot-order.mjs
```

The figures below were recorded with version 1 checkpoints.

With 1536 MiB and the quarter-speed SDK, cold boot took 405 wall seconds to confirm the full-size Home screen. Saving took 23.8 s. The compressed checkpoint was 371,637,393 bytes. Two independent profile copies reopened Home in 8.18 s and 5.69 s with the same SpringBoard and backboardd PIDs. The first Settings tap showed no app during the four-minute observation. In the second copy, a Home press followed by a Settings tap reached device dyld, then RunningBoard terminated Preferences during scene creation. Those checkpoints used the SDK default of dropping clean file-cache pages. The panel now retains them on suspend. [Cold boot and save](../../evidence/launchd/kwemu-fp16/quarter-save.ndjson) · [First restore](../../evidence/launchd/kwemu-fp16/quarter-live.ndjson) · [Second restore](../../evidence/launchd/kwemu-fp16/quarter-wake.ndjson) · [Cache-retaining storage test](../../evidence/launchd/kwemu-fp16/suspend-browser-cache.json)

### Resuming an open iOS app

On iPhone14,7 / 24B156 at ⅛ guest speed, a cold boot reached the full Home screen in 463 wall seconds. Tapping Settings brought up its list after 61.4 seconds. Tapping General brought up the page after another 27.0 seconds. Saving the 1536 MiB VM and its cache took 23.2 seconds and produced a 387,764,799-byte file.

Independent profile copies reopened General with the original Settings PID 3027, SpringBoard PID 243 and backboardd PID 252. The first matching frame appeared 3.6–8.8 seconds after the test started. Back navigation returned to Settings. In two runs, tapping General again from that list produced no verified transition before the deadline. The Home button returned to SpringBoard in a separate run. These are wall times on this Mac with the two-vCPU software renderer. [App launch and save](../../evidence/launchd/kwemu-fp16/general-save.ndjson) · [Back navigation](../../evidence/launchd/kwemu-fp16/general-first-restore.ndjson) · [Repeated row tap](../../evidence/launchd/kwemu-fp16/general-retry-row.ndjson) · [Return to Home](../../evidence/launchd/kwemu-fp16/general-return-home.ndjson)


On the cumulative rendering build, the same full firmware booted, opened Settings and General, and saved the session in 24.1 s. The private template is `render-general`. The user-facing `ios-desktop` profile is an independent copy. General returned in 3.7 s on restore. The 400 ms Back press that crashed the two earlier builds returned to Settings, preserving PIDs 246 (SpringBoard), 260 (backboardd) and 3151 (Preferences). The frame matched Settings 21.4 s after input. [Corrected boot](../../evidence/launchd/kwemu-fp16/renderer-block.ndjson) · [Corrected gesture](../../evidence/launchd/kwemu-fp16/renderer-final.ndjson)


A second restore navigated General → Settings → General. Settings appeared 16.1 s after Back. General appeared 17.6 s after the row tap. [Repeat navigation](../../evidence/launchd/kwemu-fp16/renderer-roundtrip.ndjson)

[Time from a new Chrome profile to an interactive Home screen](../launchd/first-boot/README.md)

## Opening the optimized private runtime

On the development Mac, [Open optimized iOS](open-first-boot.command) uses a separate Chrome profile with a saved Home screen, four vCPUs and 2.5 GiB of RAM. An independent copy reopened Home in 6.0 seconds, then opened Settings in 20.4 seconds and General in 10.6 seconds. Click **Suspend** and wait for **Resume** before closing to keep your current screen. On a new profile, wait for Home before the first canvas tap. The prepared target cache and normal startup clock are used on a fresh boot. The first tap switches to the longer guest deadlines used for app launches. [First-boot timings and known Home-button failure](../launchd/first-boot/README.md)

To switch to the six-vCPU profile, suspend and close the current window, then run `experiments/boot-ui/open-first-boot.command --six-cpu`. The separate private six-vCPU profile on this Mac contains the saved General page. A copy reopened General in 5.5 s, and Back returned to the Settings list in 6.1 s with the original processes. [Restored Back navigation](../../evidence/launchd/first-boot/reopen-general.ndjson) On a new profile, Chrome initializes its own iOS Data. In the fresh-profile trial six vCPUs reached Home in 7 min 17 s with the same 2.5 GiB, disk and clock settings. The default launcher continues to open the saved four-vCPU Home.
