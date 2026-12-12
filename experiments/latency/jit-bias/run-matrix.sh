#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Runs bench-bias.mjs over the RESULTS.md matrix and appends every row to OUT.
#   run-matrix.sh CACHE SITE OUT [TRIALS] -- LABEL=KERNEL:WORKLOAD:CPUS:FG:BG ...
# e.g. tip=out/kernel-tip.wasm:contention:2:none:none
set -euo pipefail
cache=$(realpath "$1") site=$(realpath "$2") trials=${4:-3}
mkdir -p "$(dirname "$3")"
out="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"
shift 4
[[ ${1:-} == -- ]] && shift
here=$(cd "$(dirname "$0")" && pwd)
for spec in "$@"; do
  label=${spec%%=*}
  IFS=: read -r kernel workload cpus fg bg <<<"${spec#*=}"
  echo "== $label $workload cpus=$cpus fg=$fg bg=$bg" >&2
  node "$here/bench-bias.mjs" "$cache/sdk/package/dist/node.mjs" "$cache/$kernel" "$site/base.cpio" \
    "$cache/flatbench-bin" "$cache/jitbias-bin/jit-ctl" "$workload" "$cpus" "$trials" "$fg" "$bg" |
    sed -u "s/^{/{\"label\":\"$label\",/" | tee -a "$out" | grep '"summary"' >&2 || true
done
