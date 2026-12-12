# UniOS kwemu patches on Unkernel 8c60aa60

These three patches carry the hosted kernel's emulator changes from Unkernel `e33fa0cd` to tip `8c60aa603a3e57e385b2abc7217702faf9a6cf81`. Each applies with plain `git apply`, in numeric order, on top of the previous one. [build-tip.sh](../kernel-build/build-tip.sh) applies them and commits each to the incremental tree.

| Patch | Source | Change at tip |
|---|---|---|
| [0001-kwemu-top-byte-ignore.patch](0001-kwemu-top-byte-ignore.patch) | Undroid `30662224` `patches/unkernel/0001` | Offsets of 2 lines only. Upstream #316 untags TBI0 **branch targets** and the `kw_run` entry PC; this patch untags **data** addresses in the TLB walk. They do not overlap. |
| [0002-cntvct-shared-monotonic-clock.patch](0002-cntvct-shared-monotonic-clock.patch) | [experiments/clock/cntvct.patch](../../clock/cntvct.patch) | Unchanged hunks. Upstream still returns retired instructions from `CNTVCT_EL0`. |
| [0003-kwemu-fp16.patch](0003-kwemu-fp16.patch) | [experiments/launchd/kwemu-fp16/cpu.patch](../../launchd/kwemu-fp16/cpu.patch) | The `tier_tests.zig` hunk now has full context, so the `--unidiff-zero` step of the old build script is no longer needed. Upstream #318 adds inline **JIT** FCVT/FCVTL from half; this patch adds FP16 **arithmetic** to the interpreter tiers. They touch different files. |

Undroid's `0002-build-android-kernel-variant.patch` is not applied, matching [build-linux.sh](../../clock/build-linux.sh). Undroid's 16 kernel patches still apply to Linux 7.3.8 after the tip's series, which adds `kw_fork_local` (#281) and Wasm CRC32/CRC32C.

What the tip brings without a local patch: #318 inline half-float FCVT/FCVTL, #319 compiled code across page-straddling vector loads, #316 TBI0 branch targets (kwemu ABI 6 → 7, built into the same `vmlinux`), and #281 fork placement in the Linux series. #271 (HttpBase 4 MiB cache) and #313 (pipelined fetches) are SDK JavaScript changes. They are not in `kernel.wasm`; the pinned `unkernel-0.3.0-261208-e33fa0c` SDK boots the tip kernel unchanged, and the browser only gets them with a rebuilt SDK.

The patches were regenerated with `git diff` after applying the originals in order on an `8c60aa60` export. All six wasm64 JIT configurations of `zig build test` passed 189 tests with 1 native-thread skip on the result. Results for the built kernel are in [../flatbench/RESULTS.md](../flatbench/RESULTS.md).
