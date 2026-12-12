#!/usr/bin/env bash
# Runtime guards for a kwemu-fast kernel: jit-ctl 5/5, clock snapshot backwards=0,
# fp16-test 74/74 with the JIT on and off, ikernel-r3 BOOT OK, and the half
# compositor kernel with the JIT on vs off (same checksum and FPSR).
#
# Usage: checks.sh CACHE SITE KERNEL   (run from the repository root)
set -uo pipefail
C=${1:?cache}; S=${2:?site}; K=${3:?kernel}
SDK=$C/sdk/package/dist/node.mjs
here=experiments/latency/kwemu-fast
fail=0
run() { echo "## $*"; "$@"; local rc=$?; echo "exit=$rc"; [[ $rc == 0 ]] || fail=1; }

echo "kernel $(sha256sum "$K")"
run node experiments/latency/jit-bias/test-jit-ctl.mjs "$SDK" "$K" "$S/base.cpio" "$C/jitbias-bin/jit-ctl" patched
run node experiments/clock/run-probe.mjs "$SDK" "$K" "$S/base.cpio" "$C/flatbench-bin/check-clock" --snapshot
run node experiments/latency/kernel-build/check-fp16.mjs "$SDK" "$K" "$S/base.cpio" "$C/flatbench-bin/fp16-test" evidence/launchd/fp16-conversion-native.log
run node experiments/latency/hid/boot-smoke.mjs "$SDK" "$K" "$S/base.cpio" "$C/out/ikernel-r4" "$C/smoke-fixture/root" \
  --jit-bias --panel-srgb --guest-env CA_DISABLE_ASYNCHRONOUS=1
run node $here/bench-half.mjs "$SDK" "$K" "$S/base.cpio" "$C/fast-bin/half" 1 on
run node $here/bench-half.mjs "$SDK" "$K" "$S/base.cpio" "$C/fast-bin/half" 1 off
echo "checks-exit=$fail"
exit $fail
