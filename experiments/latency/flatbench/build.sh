#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds the static AArch64 Linux guest programs for flatbench and the kernel
# checks inside unios-kernel-build:local (see ../kernel-build/Dockerfile).
#   build.sh OUT_DIR
# Writes OUT_DIR/{flat,fp,check-clock,fp16-test} and their SHA256SUMS.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
experiments=$(cd "$here/../.." && pwd)
mkdir -p "${1:?usage: build.sh OUT_DIR}"
out=$(cd "$1" && pwd)
# Rootless Docker maps container root to the calling user.
docker run --rm -e HOME=/tmp -e ZIG_GLOBAL_CACHE_DIR=/out/.zig-cache \
    -v "$experiments:/experiments:ro" -v "$out:/out" unios-kernel-build:local bash -euo pipefail -c '
cc=(zig cc -target aarch64-linux-musl -mcpu=generic+fullfp16 -static -O2 -Wall -Wextra -Werror)
node /experiments/latency/flatbench/gen.mjs /out/flat.c
"${cc[@]}" -Wno-unused-parameter /out/flat.c -o /out/flat
"${cc[@]}" -ffp-contract=off /experiments/latency/flatbench/fp.c -o /out/fp
"${cc[@]}" /experiments/clock/check-clock.c -o /out/check-clock
# The FP16 fixture is written for Mach-O symbol names and Xcode -march flags.
{ echo ".arch armv8.2-a+fp16"; sed "s/\b_fp16_/fp16_/g" /experiments/launchd/fp16-test/instructions.S; } > /out/fp16-instructions.S
"${cc[@]}" /experiments/launchd/fp16-test/main.c /out/fp16-instructions.S -o /out/fp16-test
cd /out && sha256sum flat fp check-clock fp16-test > SHA256SUMS
size flat fp 2>/dev/null || llvm-size flat fp
llvm-objdump -d fp | grep -cE "fcvtl2?\s" | sed "s/^/fp fcvtl instructions: /"
llvm-objdump -d fp | grep -E "fmla\s+v[0-9]+\.8h|fmul\s+v[0-9]+\.8h|fcvt\s+s[0-9]+, h|frintm\s+d" | awk "{print \$3}" | sort | uniq -c
'
cat "$out/SHA256SUMS"
