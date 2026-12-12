#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Before/after runs of the frozen flatbench ELFs (through ../jit-bias's
# bench-bias.mjs) and of ./half (bench-half.mjs), alternating the two kernels
# trial by trial so both see the same host load. Rows go to OUT (ndjson),
# each tagged with its label; summarize.mjs turns them into medians.
#   run-ab.sh CACHE SITE OUT TRIALS BEFORE_KERNEL AFTER_KERNEL -- WORKLOAD:CPUS:FG:BG ...
# WORKLOAD is flat, fp, contention (bench-bias.mjs) or half (CPUS, FG, BG
# ignored). Paths of kernels are relative to CACHE.
set -euo pipefail
cache=$(realpath "$1") site=$(realpath "$2") trials=$4 before=$5 after=$6
mkdir -p "$(dirname "$3")"
out="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"
shift 6
[[ ${1:-} == -- ]] && shift
here=$(cd "$(dirname "$0")" && pwd)
sdk=$cache/sdk/package/dist/node.mjs
for spec in "$@"; do
  IFS=: read -r workload cpus fg bg <<<"$spec"
  for trial in $(seq 1 "$trials"); do
    for side in before after; do
      kernel=$cache/${!side}
      echo "== $side $spec trial $trial" >&2
      if [[ $workload == half ]]; then
        node "$here/bench-half.mjs" "$sdk" "$kernel" "$site/base.cpio" "$cache/fast-bin/half" 1 on
      else
        node "$here/../jit-bias/bench-bias.mjs" "$sdk" "$kernel" "$site/base.cpio" \
          "$cache/flatbench-bin" "$cache/jitbias-bin/jit-ctl" "$workload" "$cpus" 1 "$fg" "$bg"
      fi | grep -v '"summary"' | sed -u "s/^{/{\"label\":\"$side\",\"spec\":\"$spec\",/" | tee -a "$out" >&2 || true
    done
  done
done
