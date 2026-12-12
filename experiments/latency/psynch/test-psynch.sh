#!/bin/sh
# Firmware-free directed condvar signal check: builds psynch-signal.cpp against
# the psynch_cv* functions of iDroid kernel/bsd.cpp, before and after
# psynch-cvsignal.patch, and runs both.
# Stock must fail (timed out on lost directed signal); patched must pass.
#
# Usage: test-psynch.sh IDROID_SRC [ROUNDS] [CONCURRENT_ROUNDS]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=$1 rounds=${2:-50} conc=${3:-500}
CXX=${CXX:-c++}
work=$(mktemp -d "${TMPDIR:-/tmp}/psynch-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/stock/kernel" "$work/patched/kernel"
cp "$src/kernel/bsd.cpp" "$src/kernel/entry.S" "$src/kernel/signals.cpp" "$src/kernel/signals.h" "$work/stock/kernel/"
cp "$work/stock/kernel/"* "$work/patched/kernel/"
# Apply termination-log.patch hunk offset if needed, or apply cleanly with fuzz=2 on raw af443779.
patch -s -d "$work/patched" -p1 --batch --forward < "$here/psynch-cvsignal.patch"

status=0
for arm in stock patched; do
  python3 -I "$here/test/extract.py" "$work/$arm/kernel/bsd.cpp" > "$work/$arm/psynch-extracted.inc"
  $CXX -std=c++20 -O2 -pthread -Wall -Wno-unused-function -I"$work/$arm" "$here/test/psynch-signal.cpp" -o "$work/$arm/psynch-signal"
  echo "== $arm"
  if "$work/$arm/psynch-signal" "$rounds" "$conc"; then result=pass; else result=fail; fi
  case $arm:$result in
    stock:fail | patched:pass) echo "$arm: $result (expected)" ;;
    *) echo "$arm: $result (UNEXPECTED)"; status=1 ;;
  esac
done
exit $status
