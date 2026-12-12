# Per-task JIT threshold in kwemu and Linux (Unit 4)

Each Linux task gets its own kwemu JIT threshold. Linux keeps it in `current->thread.kw_jit_threshold` and passes it to kwemu before every `kw_run`. iDroid's ikernel patch (Worker 2) uses the same ABI.

| prctl | Meaning |
|---|---|
| `prctl(0x574b4a54, t, 0, 0, 0)` | Set the threshold. `0` = default (131072, with kwemu's cost doubling). `1..0x7fffffff` = explicit. `0xffffffff` = suppress: no new compiles, slot allocations or evictions, but code already compiled keeps running. Any other value returns EINVAL. |
| `prctl(0x574b4a55, p, 0, 0, 0)` | Read it back. If `p != 0`, a u32 is written to `p` and the call returns 0. If `p == 0`, it returns `min(t, 0x7fffffff)`. |

The value is inherited across fork and clone and kept across execve. Kernel threads reset it to 0.

## Files

| File | What it is |
|---|---|
| `kwemu-per-task-jit.patch` | Patch on Unkernel `8c60aa60`. Adds `kw_set_jit_threshold()` and the task fields `task`, `base`, `cap` and `suppress` to the JIT state. Adds the build options `-Dkwemu-jit-slots` (default 1024) and `-Dkwemu-ten-ops` (default 131072). Non-default slot counts get room by shrinking the nursery (`jit_extra_ops`), so the default layout is unchanged. Adds one unit test. |
| `linux-per-task-jit.patch` | Patch on Linux 7.3.8 under `arch/wasm`. Adds the `thread_struct` field, the two prctl cases in `kernel/sys.c`, `copy_thread`, the hook in `user_mode_loop`, a no-op stub in `kwemu_stub.c`, and the `kw_emu.h` copy. |
| `../kernel-build/build-jitbias.sh` | Builds `out/kernel-jitbias.wasm`. Set `SLOTS=4096` and `TEN=262144` to get `kernel-jitbias-s4096-t262144.wasm`. Pass `--no-test` to skip `zig build test`. |
| `jit-ctl.c`, `test-jit-ctl.mjs` | Guest tool for `--get`, `--set N [-- CMD]` and `--selftest`, plus its test, which runs in a stock mode and a patched mode. |
| `bench-bias.mjs`, `run-matrix.sh` | Run the frozen `flat` and `fp` ELFs under `jit-ctl`. Results are appended to `bench.ndjson`. |
| `checks.log` | Transcripts of the guard runs. |

Kernels used:
- `kernel-tip.wasm`: `3ac6facc6a76…`
- `kernel-jitbias.wasm`: `575cbfeccf531eaa067c897df9634b8a03d9e6dd0192d41dd82f60bbce46f9e9`
- `kernel-jitbias-s4096-t262144.wasm`: `a3666792acc5…`

`jit-ctl` sha256: `500cc154…`.

## Guards (Slimbook, all green)

- **`zig build test`:** all 6 wasm64+jit configs pass (a64, a64-nosimd, a64-chain, a64-v2, a64-v2-notail, a64-nofma). Each gives 190 passed, 1 skipped, 0 failed, against 189 on the tip. The extra test is `a64 jit: a task's own threshold, and a suppressed task compiles nothing new`.
- **`test-jit-ctl` on stock `kernel-tip`:** 2/2. Set and get both return EINVAL and exit 2. This is the red check.
- **`test-jit-ctl` on `kernel-jitbias`:** 5/5.
  - The selftest passes readback, fork and exec for 0, 1, 2048, 4096, 1048576, 0x7fffffff and suppress.
  - A command run under `--set 2048` sees 2048.
  - A shell child of a suppressed task sees 4294967295.
  - Other tasks keep 0.
  - 0x80000000 is refused with EINVAL.
- **Clock probe `--snapshot`:** exit 0, with migrations=128 and backwards=0 on both boots.
  - The sleeps were 60,535,253 ns and 60,222,087 ns, both inside their bounds.
  - The restore took 255,570,465 ns, inside its bounds.
- **FP16:** 74/74 checks with the JIT on and 74/74 with it off, native-match=true.

## Frozen flatbench, 3-trial medians

Every row is `ok:true` with the expected checksum: `eab9570b` for flat, and the 448-hex-digit fp checksum.
- In flat and fp rows, `fg` is the threshold of the only task.
- In contention rows, `fg` is the threshold of the foreground `w fg`. `bg` is the threshold of 4 background `w bg` tasks, which run the same ELF.
- The JIT columns are counters summed over all vCPUs.

### Default behaviour: no regression

| Workload | Kernel | Guest ms | Compiled | Compile ms | Freed | Bytes |
|---|---|---:|---:|---:|---:|---:|
| flat, 2 vCPU | tip | 7,512 | 5 | 1.7 | 2 | 12,868 |
| flat, 2 vCPU | jitbias | 7,246 | 5 | 1.7 | 2 | 12,868 |
| fp, 2 vCPU | tip | 247 | 3 | 2.3 | 0 | 38,309 |
| fp, 2 vCPU | jitbias | 259 | 3 | 2.2 | 0 | 38,309 |
| contention, 2 vCPU | tip | 21,525 | 1,833 | 948 | 1,562 | 24,931,098 |
| contention, 2 vCPU | jitbias | 18,113 | 1,891 | 819 | 1,610 | 25,882,160 |
| contention, 4 vCPU | tip | 11,310 | 2,616 | 1,268 | 1,961 | 31,255,368 |
| contention, 4 vCPU | jitbias | 9,704 | 2,670 | 1,199 | 1,998 | 31,611,345 |

At the default setting the JIT counters match tip. The guest-ms differences are noise:
- fp trials range from 230 to 406 ms on both kernels.
- The tip contention-2 median includes a slow first boot (trials of 28.1, 21.5 and 20.0 s).

### Foreground threshold sweep: flat alone, 2 vCPU

| fg | Slots | Guest ms | Compiled | Compile ms | Freed | Bytes |
|---:|---:|---:|---:|---:|---:|---:|
| default | 1024 | 7,246 | 5 | 1.7 | 2 | 12,868 |
| 65536 | 1024 | 7,110 | 4 | 1.3 | 2 | 8,019 |
| 16384 | 1024 | 7,050 | 1,053 | 173 | 447 | 3,469,779 |
| 2048 | 1024 | 20,640 | 55,741 | 7,903 | 55,068 | 151,489,121 |
| 512 | 1024 | 206,080 | 289,146 | 47,547 | 288,446 | 744,952,208 |
| 2048 | 4096, ten 256K | 25,968 | 49,081 | 9,834 | 47,463 | 131,262,879 |

**A low foreground threshold makes flat slower.** The default already compiles flat's hot loop: 5 modules, 2 evictions. Lowering the threshold only pulls in more of flat's 5.5 MiB of cold text, and that working set does not fit.
- At 16 bytes of ops per instruction, flat's text is about 22 MiB of ops. The whole of `kw_cpu` is 9 MiB.
- So at 2048 the compiled set churns through the 128K-op tenured ring and the slot pool. Nearly every compile is later freed: 55,741 compiled against 55,068 freed.
- Values of 16384 and 65536 are within noise of the default (−2.7% and −1.9%).

**More JIT slots don't help.** 4096 slots with a 256K-op ring made 12% fewer compiles at fg=2048, but the median was slower and the trials were noisy (55.2, 20.0 and 26.0 s). The real limit is op storage in the fixed 9 MiB `KW_CPU_SIZE`, not the slot count. Raising the slot count alone only shrinks the nursery.

My recommendation is to keep 1024 slots and the default ten_ops. I did not run `zig build test` with `-Dkwemu-jit-slots=4096`; that build was compiled only with `--no-test`.

### Contention: foreground `w fg` plus 4 background `w bg`

| vCPU | fg | bg | Guest ms (fg) | Compiled | Compile ms | Freed | Bytes |
|---:|---|---|---:|---:|---:|---:|---:|
| 2 | default | default | 18,113 | 1,891 | 819 | 1,610 | 25,882,160 |
| 2 | default | suppress | 18,912 | 136 | 31 | 28 | 364,006 |
| 2 | 16384 | suppress | 26,541 | 523 | 159 | 130 | 1,205,323 |
| 2 | 16384 | 1048576 | 18,950 | 6,885 | 2,328 | 6,433 | 62,836,799 |
| 4 | default | default | 9,704 | 2,670 | 1,199 | 1,998 | 31,611,345 |
| 4 | default | suppress | 8,575 | 318 | 61 | 77 | 843,040 |
| 4 | 16384 | suppress | 9,202 | 493 | 90 | 138 | 1,153,595 |

These rows are on `kernel-jitbias`. The default/default rows are the same ones as in the no-regression table.

- **Background installs and evictions do drop to near 0** with `bg=suppress`, the best setting (fg left at its default):
  - At 2 vCPU, compiles fall from 1,891 to 136 (−93%) and frees from 1,610 to 28 (−98%).
  - At 4 vCPU, compiles fall from 2,670 to 318 (−88%) and frees from 1,998 to 77 (−96%).
  - Compile time falls by more than 95%.
- **The foreground guest-ms target of −25% is not met** against the same kernel's default:
  - At 4 vCPU, fg time drops from 9,704 to 8,575 ms (−11.6%). Against tip's 11,310 it is −24%, but that gap is mostly noise.
  - At 2 vCPU, it goes from 18,113 to 18,912 ms (+4%), which is within noise.
- **fg=16384 hurts under contention.** At 2 vCPU it took 26.5 s, a median over trials of 28.7, 26.5 and 22.3 s.
- **bg=1048576 is worse than either option.** At that threshold background tasks still compile flat's cold regions, and evictions triple (6,433 frees).

The background tasks run the same `flat` binary as the foreground. Their compiled blocks are shared through the VA-keyed block cache, so suppressing them also takes away code the foreground would reuse. With a different background binary (installd, dexopt), suppression should help the foreground more. That case has not been measured here, because flatbench is frozen.

### Recommendation

- Ship the ABI, and use `suppress` for background, install and dexopt tasks. It removes almost all JIT churn at no cost to the foreground.
- Leave the foreground at the default (`0`). A lower foreground threshold is a loss on a 9 MiB `kw_cpu`.
- To get the −25% foreground target, make op storage bigger (a larger `KW_CPU_SIZE` / tenured ring) rather than adding slots or lowering thresholds.

## M2 Pro acceptance commands

Run these from the repo root. `C` is the build cache, holding `sdk/`, `flatbench-bin/`, `jitbias-bin/jit-ctl` and `out/kernel-tip.wasm`.

```sh
C=/path/to/unios-build-cache; S=$C/site/.build/site; SDK=$C/sdk/package/dist/node.mjs; K=$C/out/kernel-jitbias.wasm
experiments/latency/kernel-build/build-jitbias.sh          # zig build test (6 configs) + out/kernel-jitbias.wasm
zig cc -target aarch64-linux-musl -static -O2 -Wall -Wextra -Werror \
  experiments/latency/jit-bias/jit-ctl.c -o $C/jitbias-bin/jit-ctl
node experiments/latency/jit-bias/test-jit-ctl.mjs $SDK $C/out/kernel-tip.wasm $S/base.cpio $C/jitbias-bin/jit-ctl stock    # expect 2/2 (EINVAL)
node experiments/latency/jit-bias/test-jit-ctl.mjs $SDK $K $S/base.cpio $C/jitbias-bin/jit-ctl patched                     # expect 5/5
node experiments/clock/run-probe.mjs $SDK $K $S/base.cpio $C/flatbench-bin/check-clock --snapshot
node experiments/latency/kernel-build/check-fp16.mjs $SDK $K $S/base.cpio $C/flatbench-bin/fp16-test evidence/launchd/fp16-conversion-native.log
experiments/latency/jit-bias/run-matrix.sh $C $S /tmp/jitbias.ndjson 3 -- \
  tip=out/kernel-tip.wasm:flat:2:none:none bias=out/kernel-jitbias.wasm:flat:2:none:none \
  tip=out/kernel-tip.wasm:fp:2:none:none bias=out/kernel-jitbias.wasm:fp:2:none:none \
  bias=out/kernel-jitbias.wasm:contention:4:none:none bias=out/kernel-jitbias.wasm:contention:4:none:suppress
```
