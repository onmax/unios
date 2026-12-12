# Larger `kw_cpu` arena/slots and inline binary16 JIT (`kwemu-fast`)

Two changes on top of Unkernel `8c60aa60` + `../unkernel-rebase/` + `../jit-bias/`:

1. **Configurable `KW_CPU_SIZE` (32 MiB), 4,096 JIT slots, 1,048,576-op tenured ring** (`kwemu-fast.patch` + `linux-kw-cpu-size.patch`).
   - Default `kw_cpu` is 9 MiB with 1,024 JIT module slots and a 131,072-op tenured ring. Under wide flat code (Swift/UIKit/AttributeGraph) with lowered foreground thresholds, 1,024 slots evict hot blocks continuously.
   - Raising `KW_CPU_SIZE` to 32 MiB (`-Dkwemu-cpu-mib=32 -Dkwemu-ten-ops=1048576 -Dkwemu-jit-slots=4096`) keeps the full extra 23 MiB in the decoded-op arena (64K ops/MiB) while quadrupling compiled module slots per vCPU (4,096) and 8×-ing the tenured op ring (1M ops).
2. **Inline binary16 conversions and vector arithmetic in the Wasm SIMD JIT** (`kwemu-fast.patch`).
   - Scalar `FCVT Hd, Sn` (`src/a64/jit/generic.zig`) for zero and normal IEEE half magnitudes (`2^-14 .. 65504`, `RMode = nearest`, `AHP = 0`).
   - Vector `FCVTN`/`FCVTN2 .4h/.8h, .4s` (`src/a64/jit/vec.zig`) in Wasm SIMD.
   - Vector `FADD`/`FSUB`/`FMUL .4h/.8h` (`FEAT_FP16`, `FPCR = 0`) widened to binary32 SIMD (`f32x4`) with `TwoSum` inexact tracking (`FPSR.IXC`), falling back to `opexec.jitFp` (with hand-back when `fp16.simd` rejects `FPCR != 0`).

## Build

Requires `../kernel-build/Dockerfile` (`unios-kernel-build:local`) and `CACHE/tip-build/tool/wasm-ld` from `../kernel-build/build-tip.sh`:

```sh
JOBS=4 ./experiments/latency/kwemu-fast/build-fast.sh /path/to/cache
```

Produces `CACHE/out/kernel-fast.wasm` (`sha256: 926e0655afa01c7d55d23c45b13e5c506f1de36ddcf2a1774331f9db8216195f`).

## Verification

- **Unit tests (`zig build test`):** 258/258 passed at default 9 MiB (native + all 6 Wasm64 JIT host modes + e2e); 258/258 passed at `MIB=32 TEN=1048576 SLOTS=4096` after sizing `tier_tests.zig`'s arena-reset test against `m.cpu.priv.nursery`.
- **Runtime guards (`./experiments/latency/kwemu-fast/checks.sh`):**
  - `test-jit-ctl.mjs`: 5/5 passed.
  - `check-clock --snapshot`: `migrations=128 backwards=0`, clean snapshot restore.
  - `fp16-test`: 74/74 `native-match=true` (JIT on and JIT off).
  - `boot-smoke.mjs` with `ikernel-r4`: `linux up in 610 ms`, `BOOT OK`.
  - `half` compositor benchmark JIT on vs JIT off: identical checksum `022e1cff` and `fpsr=18` (`117 ms` vs `1,420 ms`).

## Paired A/B results (Slimbook x86-64, Node 24, 2 alternating trials each)

`before` = `kernel-jitbias.wasm` (9 MiB, 1,024 slots), `after` = `kernel-fast.wasm` (32 MiB, 4,096 slots, inline binary16 JIT):

| Workload (`spec`) | Before median | After median | Evictions (`freed`) | Delta |
|---|---:|---:|---:|---|
| `half:1:0:0` (FP16 RGBA blend) | 1,184 ms (960, 1,184) | **139 ms** (114, 139) | — | **8.5× faster** (`022e1cff`, `fpsr=18`) |
| `fp:1:0:0` (frozen `flatbench/fp`) | 332 ms (332, 303) | **180 ms** (180, 179) | 0 → 0 | **1.8× faster** (-44%) |
| `flat:1:0:0` (default threshold) | 7,625 ms (7,625, 7,407) | 8,020 ms (7,008, 8,020) | 2 → 2 | noise (only 5 blocks compiled) |
| `flat:1:8192:0` | 10,084 ms (10,084, 9,847) | **9,284 ms** (8,981, 9,284) | **5,831 → 1,673** (-71%) | -8% cold, 71% fewer evictions |
| `flat:1:4096:0` | 13,638 ms (13,638, 12,609) | **11,138 ms** (10,769, 11,138) | **20,614 → 7,982** (-61%) | -18% cold, 61% fewer evictions |
| `flat:1:2048:0` | 29,167 ms (29,167, 22,920) | **18,250 ms** (15,110, 18,250) | **55,750 → 18,354** (-67%) | -37% cold, 67% fewer evictions |

## Live iOS 24B156 status

Pending Arm G run on Maxi's Apple M4 MacBook Pro (Mac was asleep when `kernel-fast.wasm` finished building; `ikernel-r4` + `kernel-jitbias.wasm` Arm F already verified 24/24 continuous taps with 0 hangs, Back 2.43–2.50 s, General 3.96–4.04 s, Home 5.8 s).
