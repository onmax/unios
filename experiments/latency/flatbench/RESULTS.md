# flatbench results: pinned kernel vs Unkernel tip

The kernel built on Unkernel tip `8c60aa60` passed the clock and FP16 checks and computed every flatbench checksum correctly. On Slimbook it ran no faster than the pinned kernel. Flat-UI time was the same, the FP loop was 18% faster with overlapping ranges, and foreground time under 2-vCPU contention was about 20% **slower** in a noisy sample. These loops do not reach the code that the tip's JIT changes speed up.

## Kernels

| | SHA-256 | Source |
|---|---|---|
| Baseline | `14a003075a5055c2d71144f404af56819427cc580b3418e32b3ab773f0a4f75a` | Served `kernel.wasm`: Unkernel `e33fa0cd` with the `--fp16` profile |
| Tip | `3ac6facc6a767fe66c930bf1704021597ad144cda9d91bcf8151425105335067` | [build-tip.sh](../kernel-build/build-tip.sh): Unkernel `8c60aa60` with the [rebased patches](../unkernel-rebase/) |

Both ran on SDK `unkernel-0.3.0-261208-e33fa0c` (`node.mjs`) with `base.cpio` `789b4184…`, in Node 24.21.0 on Slimbook (x86_64, 16 cores shared with other agents' jobs). Each trial booted a fresh VM with JIT on and 512 MiB.

## Kernel checks on the tip build

| Check | Result |
|---|---|
| `zig build test` | 6 wasm64 JIT configurations: 189 passed, 1 native-thread skip, 0 failed each |
| `cntvct` two-vCPU clock, with snapshot and restore | Exit 0. Sleep counter 60,726,168 ns within bounds 60,720,849 to 60,734,764 ns. 0 backwards in 128 migrations, both boots. Across restore, 271,969,755 ns within 271,963,484 to 271,974,274 ns |
| FP16 fixture, JIT on and off | 74/74 checks. Stdout matches the native Apple transcript [fp16-conversion-native.log](../../../evidence/launchd/fp16-conversion-native.log) byte for byte. The baseline kernel also matched |

Transcripts: [tip-checks.log](tip-checks.log).

## Benchmark medians (3 trials each)

Guest time is measured by `clock_gettime(CLOCK_MONOTONIC)` inside the guest around the workload. Compiled counts and callback times are SDK JIT counters for the whole command, summed over all vCPUs.

| Workload | vCPUs | Baseline guest ms | Tip guest ms | Baseline compiled / compile ms | Tip compiled / compile ms |
|---|---:|---:|---:|---:|---:|
| Flat UI, alone | 2 | **7,238** (6,951–7,554) | **7,198** (6,964–7,833) | 5 / 1.8 | 5 / 2.0 |
| FP compositor/layout | 2 | **371** (284–499) | **304** (234–446) | 3 / 2.6 | 3 / 2.4 |
| Flat UI + 4 busy background | 2 | **18,261** (17,581–20,945) | **22,304** (21,882–22,715) | 1,892 / 829 | 1,831 / 1,027 |
| Flat UI + 4 busy background | 4 | **11,831** (11,075–11,961) | **11,562** (11,370–11,977) | 2,365 / 1,368 | 1,820 / 1,060 |

Each workload ran baseline then tip, in the order above. Rows: [ab.ndjson](ab.ndjson). The 2-vCPU contention case then ran three more alternating baseline/tip pairs: baseline 18,339, 18,567 and 21,282 ms; tip 17,117, 24,470 and 23,092 ms ([contention-alternating.ndjson](contention-alternating.ndjson)). Across all six runs the medians were 18,453 ms for the baseline and 22,510 ms for the tip. In one pair the tip was faster. The host ran other agents' builds at the same time, so the gap is suggestive, not established. Unkernel #281 keeps a forked child on its parent's CPU when the parent is the only runnable task, and the guest shell forks all five processes. That could explain a 2-vCPU difference, but nobody has tested it. Run the M2 Pro repeat before deciding.

Flat UI alone confirms the model: of about 6,000 functions, only the dispatch stub and loop compiled (5 modules), so the foreground ran interpreted, as a SwiftUI/UIKit call graph does. Under contention the foreground took 2.5× (2 vCPUs) and 1.6× (4 vCPUs) as long, while background windows caused about 1,900 to 2,400 installs and 1,600 to 1,900 frees during the run. These are the numbers that Round 2's per-task JIT threshold must reduce.

## Red check

Each binary had one instruction changed, and the runner had to fail:

- `flat`: bit 5 of the MOVK at file offset `0x300000` (`0x72a419ea`) flipped. The guest exited 0 with checksum `fe9f2acc`, expected `eab9570b`. `ok:false`, exit 1.
- `fp`: the first `fmul v.8h` (offset `0x1640`, `0x6e511e10`) changed to `fadd v.8h`. All eight FMUL bit-sum lanes of the checksum differed; the FMA accumulators, scalar and layout words still matched. `ok:false`, exit 1.

## Frozen benchmark

| File | SHA-256 |
|---|---|
| `flat` (5,775,656 bytes of text, 6,144 functions × 72 ops, 1,382,881 calls) | `572842117ca8460f91129ebbd191c7097464a5aa968483395e249985e65bcca7` |
| `fp` | `23509baa6d4c626736a6fcb8132a2095bd3e0fb8625565140f0767333268822c` |
| `check-clock` | `d1b24e65ab521d60596b86734e0021f7db5d0c59ca58d428c5a69255e5f09e1c` |
| `fp16-test` (Linux build of `experiments/launchd/fp16-test`) | `3656a569613a4e56235439eb7797200fdc1eefb1acb54b71f208e284070c1054` |

Expected checksums come from [model.mjs](model.mjs), not from a guest run: flat `eab9570b`, fp `496e6703…2e204`. Reproduction steps are in [README.md](README.md).
