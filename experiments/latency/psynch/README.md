# Directed condvar signal deadlock fix (`psynch_cvsignal`)

Backport of upstream `tiann/iDroid` commit `0a2e117e` (`kernel: preserve directed condition signals before a waiter parks`, PR #223) onto pinned iDroid `af443779`.

## Why it matters

During repeated `General` / `Back` taps in Settings (iOS 24B156), `Preferences` hangs after 1 to 4 transitions even though touches still wake `backboardd` and `Preferences`'s event threads. Both the `Preferences` main thread (`__MovableLockLock` in `SwiftUICore`) and its SwiftUI render thread (`__MovableLockSyncMain`) sit blocked in `pthread_cond_wait`.

SwiftUI hands its global `MovableLock` between threads with `pthread_cond_signal_thread_np` (`B_psynch_cvsignal` with `a[3] != 0`). Unlike `pthread_cond_broadcast`, Apple's `libpthread` does not advance the condvar's userspace `U` sequence word before calling the kernel for a directed signal. In pinned iDroid `af443779`, `B_psynch_cvsignal` only runs `FUTEX_WAKE` on `U`. If the signal arrives after the waiter releases its mutex and samples `U` but before it enters `FUTEX_WAIT(u, seen)`, the wake is lost and the waiter sleeps forever.

`psynch-cvsignal.patch` publishes the signaller's `L` sequence word (`a[1] & ~0xff`) into `U` via a fault-contained 32-bit CAS (`idroid_guest_cas32` in `kernel/entry.S`, recovered in `kernel/signals.cpp` on `SIGSEGV`/`SIGBUS`) before calling `FUTEX_WAKE(..., INT32_MAX)`.

## Files

- `psynch-cvsignal.patch` — patch against iDroid `af443779` (with the hosted patch stack).
- `test-psynch.sh` — firmware-free test that compiles the extracted `psynch_cv*` functions from stock vs patched `kernel/bsd.cpp`. Verifies stock times out on the pre-park race and patched passes 100% of deterministic, concurrent, misaligned-condvar, and fault-containment checks.

## Verification

```sh
./experiments/latency/psynch/test-psynch.sh /path/to/idroid-af443779
```
