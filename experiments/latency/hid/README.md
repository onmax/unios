# Missed taps: the HID queue's lost wakeup

backboardd reads touches from a 64 KiB `IODataQueue` that ikernel shares with it. ikernel writes an event, then sends an empty Mach message to backboardd's notification port, but only when the queue was empty before the write. backboardd drains the queue on each message and then waits for the next one. If ikernel sends no message for a write that lands in an empty queue, the event stays unread until the next touch. A tap whose up phase is stranded this way never completes. Preferences then gets no event, uses almost no CPU and draws no frame.

[hid-wake.patch](hid-wake.patch) applies to iDroid `af443779` after the hosted patch stack, before [display-srgb.patch](../display/display-srgb.patch). It changes `kernel/iokit.cpp`, `kernel/hostlink.cpp` and `kernel/hostlink.h` (38 lines added, 8 removed).

## Two lost-wakeup paths in `hid_enqueue`

1. **Store-load race.** ikernel publishes the new tail with a release store. It then checks the head with an acquire load to decide whether to notify. Apple's client, `IODataQueueDequeue`, publishes the head and then issues a sequentially consistent fence before it rereads the tail. XNU's `IOSharedDataQueue::enqueue` has the matching fence on the writer side, and ikernel does not. Without that fence, C++ lets the tail store pass the head load. Each side then sees the other's old value: ikernel sees a non-empty queue and sends nothing, and backboardd sees an empty queue and waits. The patch adds `__atomic_thread_fence(__ATOMIC_SEQ_CST)` (`dmb ish` on arm64) between the store and the load.
2. **Events before the port.** At af443779, events written after backboardd maps the queue but before it registers its notification port are queued with no message. Every later write then sees a non-empty queue, so no message is ever sent. Upstream `tiann/iDroid` `0c561efe` drops such events instead (`if (!d.queue || !d.notify_port) return;`). The patch keeps them, and `io_connect_set_notification_port` now signals the new port when the queue holds unread events.

The patch does not change the kevent and Mach port paths that deliver the message (`ipc::enqueue`, `post_hook`, `watch_main`, `kevent.cpp` `produce`). Reading them found no lost wakeup that a firmware-free test could reproduce. [kevent-wake.patch](../kevent-wake.patch) remains a separate fix.

## The `IDWK` wake packet

The patch adds one host-to-guest packet to the panel link (TCP `--panel-port`, little-endian, 20 bytes like every other input packet):

| Offset | Type | Value |
|---:|---|---|
| 0 | u32 | magic `0x4b574449`, the bytes `I D W K` |
| 4 | u32 | sequence number, chosen by the host, written to the `--log load` line |
| 8 | u32 | 0 (reserved) |
| 12 | u32 | 0 (reserved) |
| 16 | u32 | 0 (reserved) |

For each HID service with a mapped queue and a notification port, ikernel compares the head and tail. If unread events remain, it sends the same empty message a write would send. It never writes to the queue or changes finger state, so a wake cannot inject or repeat a touch. ikernel ignores the reserved words. `--log load` prints `hid: wake N from the host, K queue(s) signaled`.

**A stock ikernel closes the panel connection when it receives this packet.** `touch_main` treats an unknown magic as the end of the stream, then reports the disconnect, which lifts every finger. Send `IDWK` only to an ikernel built with this patch. `experiments/boot-ui/panel.mjs` `wake()` already builds this exact packet, and the HID watchdog in `boot.mjs` sends it. Enable the watchdog only together with the patched ikernel.

## Firmware-free regression test

`test-hid.sh IDROID_SRC [CYCLES] [ROUNDS]` copies `hid_enqueue` and the new helpers, unchanged, out of an iokit.cpp from before and after the patch ([test/extract.py](test/extract.py)). [test/hid-queue.cpp](test/hid-queue.cpp) runs them against a model of Apple's dequeue (fence included) and of backboardd's drain-on-message loop. The test fails if any event is lost, repeated or out of order, or if a wakeup stalls. A stall means the client waited 30 ms while events sat in the queue with no message pending. The scenarios:

- `rapid-taps`: `CYCLES` down/up pairs from a host thread with back-pressure, repeated `ROUNDS` times.
- `rapid-taps+IDWK`: the same, with a third thread sending a wake every 50 µs.
- `early-touch`: a down and an up queued before the port is registered, then one more tap.
- `idwk`: a wake on an empty queue sends nothing, and on an unread queue it sends one message and leaves the queue unchanged.

On Slimbook (x86-64, whose store buffer allows the same store-load reordering) with 100 cycles and 300 rounds:

```
== stock
251 rapid-tap rounds passed
rapid-taps: 100 down/up cycles, 200 events received, 0 lost, 0 reordered, 1 stalled wakeups, 1 notifications, 0 IDWK wakes: FAIL   (49 such rounds)
stock: fail (expected)
== patched
300 rapid-tap rounds passed
rapid-taps+IDWK: 100 down/up cycles, 200 events received, 0 lost, 0 reordered, 0 stalled wakeups, 4 notifications, 1 IDWK wakes: PASS
early-touch: queued before the port, woken 1, next tap woken 1, 3 of 3 events: PASS
idwk: empty queue sends nothing, unread queue re-signalled without a new entry: PASS
ALL PASS
patched: pass (expected)
```

At least one wakeup stalled on 49 of 300 stock rounds (16%) in this run and on 103 of 300 in a second run. The rate depends on load on the host. The test harness recovers stalled events, so none count as lost. In the guest they wait until the next touch. Hosted measurements missed 4 of 49 restored taps (8%).

**Limits.** On native arm64, ikernel's acquire load compiles to `LDAR`, which cannot pass an earlier `STLR`. The race is therefore C++-level and visible on x86-64. Whether the hosted CPU (kwemu translating to WebAssembly) or the M2 Pro's ikernel build can reorder these accesses is not measured. The test does not cover backboardd's real event system or the kevent path.

## Build and boot on Slimbook

`/home/maxi/.t3/scratch/unios-build-cache/idroid-build/build.sh` configures the build with NDK r29 (`29.0.14206865`, `android-33`, arm64-v8a, RelWithDebInfo) and `-j4`, then strips it with `llvm-objcopy --strip-debug --remove-section .note.gnu.build-id`.

| ikernel | Bytes | SHA-256 | `.text` |
|---|---:|---|---|
| Hosted (deployed) | 1,297,472 | `d7999d1f…cbb06` | 702,644 B, `dac02208…` |
| Slimbook rebuild of the stack | 1,297,280 | `e49b4da8…78867` | identical, `dac02208…` |
| Stack + hid-wake + display-srgb | 1,299,784 | `c06e1540…ef0b` | 704,692 B |

Only build paths differ between the hosted file and the rebuild. The patched binary is at `unios-build-cache/out/ikernel-patched`, outside git.

[boot-smoke.mjs](boot-smoke.mjs) boots the hosted `kernel.wasm` and `base.cpio` with Unkernel's Node SDK (`unkernel@0.3.0-261211-8c60aa6` `dist/node.mjs`, Node 24.21). It runs ikernel on the repository's freestanding fixture (`experiments/guest.S`, `dyld.S`, `fixture.py`):

```
$ node experiments/latency/hid/boot-smoke.mjs $UNKERNEL/dist/node.mjs kernel.wasm base.cpio ikernel-patched $FIXTURE/root
linux up in 795 ms: Linux aarch64
ikernel usage: exit 2; panel options [--panel-port N] [--panel-scale 1|2|3] [--panel-srgb]
smoke guest: "done\nexit 0"
BOOT OK
```

## M2 Pro acceptance (real firmware)

Run on the M2 Pro with the prepared six-vCPU installation. Use the patched ikernel in one arm and the hosted ikernel in the other. Both arms run with the same clock settings and `diagnostics=1`.

1. Boot to Home, open Settings and restore General, as in [../README.md](../README.md).
2. Run 100 taps that alternate General and Back, at 120 ms presses, with `HID watchdog` wakes enabled only in the patched arm.
3. Pass when the patched arm misses 0 of 100 transitions and the control misses at least one. With the control's 8% rate, 100 taps miss about 8.
4. In the patched arm's log, count the `hid: wake N … K queue(s) signaled` lines with `K > 0`. Each one is a stall the watchdog rescued. If such lines occur without the watchdog arm missing taps, the fence alone did not cover every lost wakeup. Look next at the kevent path, and keep the watchdog.
5. No `push_surface` assertion and no RunningBoard termination appear, and backboardd keeps its PID.
