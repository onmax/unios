# flatbench

A firmware-free benchmark of the guest code shapes that keep UniOS taps slow: a flat call graph that stays interpreted, a foreground process competing with busy background processes for JIT work, and compositor/layout floating point. It needs no Apple firmware. Results: [RESULTS.md](RESULTS.md).

| Workload | Guest program | What it models |
|---|---|---|
| `flat` | `flat fg` | 6,144 distinct functions of 72 32-bit operations each, 5.5 MiB of text. Each runs 50 to 400 times in a scattered order through one hot dispatch stub. Only the stub and its loop exceed the JIT threshold of 131,072 retired instructions; every function body stays interpreted. |
| `contention` | 4 × `flat bg ID MS`, then `flat fg` | Each background process calls a 64-function window from its own slice of the text and advances the window by one function every 64 passes. Its blocks keep compiling and being evicted while the foreground runs. Run with 2 and 4 vCPUs. |
| `fp` | `fp` | Eight-lane binary16 FMUL and FMLA, FCVTL widening into float accumulators, scalar FCVT from half, and a binary64 pixel-rounding layout loop. |

[model.mjs](model.mjs) is the single description of both programs. [gen.mjs](gen.mjs) writes `flat.c` from it. [bench.mjs](bench.mjs) computes the expected checksums from it in JavaScript and fails if the guest disagrees. In `fp.c`, the inputs and operations keep every half product and fused sum exact in binary64, so `Math.f16round` gives the correctly rounded reference.

## Run

Build the image in [../kernel-build](../kernel-build/README.md) first. `CACHE` holds the unpacked SDK (`tar -xzf unkernel-0.3.0-261208-e33fa0c.tgz -C "$CACHE/sdk"`). `SITE` is the unpacked hosted site with the served `kernel.wasm` and `base.cpio`.

```sh
f=experiments/latency/flatbench
$f/build.sh "$CACHE/flatbench-bin"   # flat, fp, check-clock, fp16-test and SHA256SUMS
for kernel in "$SITE/kernel.wasm" "$CACHE/out/kernel-tip.wasm"; do
  for w in 'flat 2' 'fp 2' 'contention 2' 'contention 4'; do
    node $f/bench.mjs "$CACHE/sdk/package/dist/node.mjs" "$kernel" "$SITE/base.cpio" "$CACHE/flatbench-bin" $w 3
  done
done
```

Compare `SHA256SUMS` with the frozen digests in [RESULTS.md](RESULTS.md). Two Slimbook builds gave identical `fp`, `check-clock` and `fp16-test`; `flat` was built once from the final source. Each trial boots a fresh VM and prints one JSON row. The last line is a summary with medians, `ok`, and the kernel and ELF SHA-256. The exit status is 1 if any checksum differs. The flat model takes about 7 s of host CPU to compute before the first boot.

Kernel checks for a new `kernel.wasm`:

```sh
node experiments/clock/run-probe.mjs "$CACHE/sdk/package/dist/node.mjs" "$KERNEL" "$SITE/base.cpio" \
  "$CACHE/flatbench-bin/check-clock" --snapshot
node experiments/latency/kernel-build/check-fp16.mjs "$CACHE/sdk/package/dist/node.mjs" "$KERNEL" "$SITE/base.cpio" \
  "$CACHE/flatbench-bin/fp16-test" evidence/launchd/fp16-conversion-native.log
```

## M2 Pro repeat

Earlier UniOS measurements came from an Apple M2 Pro, and Slimbook's numbers were taken under other agents' load. To repeat the comparison there, install Node 24 and Docker Desktop. Copy `kernel-tip.wasm` from the cache, or rebuild it with `build-tip.sh`; the Dockerfile builds for arm64. Then run the loop above with 5 as the last argument, alternating kernels per trial for the `contention 2` case. The tip passes if every row is `ok:true` and its medians are no worse than the baseline's. The open question from Slimbook is the 2-vCPU contention gap; see [RESULTS.md](RESULTS.md).
