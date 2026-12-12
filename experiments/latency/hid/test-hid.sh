#!/bin/sh
# Firmware-free HID queue check: builds hid-queue.cpp against the hid_* functions of an
# iDroid tree with the UniOS patch stack, before and after hid-wake.patch, and runs both.
# The stock build must fail and the patched one must pass.
#
# Usage: test-hid.sh IDROID_SRC [CYCLES] [ROUNDS]
#   IDROID_SRC  iDroid af443779 with the hosted patch stack, without hid-wake.patch
#   CYCLES      touch down/up cycles per round (default 100)
#   ROUNDS      rounds of the rapid-tap scenario without IDWK (default 300)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=$1 cycles=${2:-100} rounds=${3:-300}
CXX=${CXX:-c++}
work=$(mktemp -d "${TMPDIR:-/tmp}/hid-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/stock/kernel" "$work/patched/kernel"
cp "$src/kernel/iokit.cpp" "$src/kernel/hostlink.cpp" "$src/kernel/hostlink.h" "$work/stock/kernel/"
cp "$work/stock/kernel/"* "$work/patched/kernel/"
patch -s -d "$work/patched" -p1 --batch < "$here/hid-wake.patch"

status=0
for arm in stock patched; do
  python3 -I "$here/test/extract.py" "$work/$arm/kernel/iokit.cpp" > "$work/$arm/hid-extracted.inc"
  $CXX -std=c++20 -O2 -pthread -Wall -Wno-unused-function -I"$work/$arm" "$here/test/hid-queue.cpp" -o "$work/$arm/hid-queue"
  echo "== $arm"
  if "$work/$arm/hid-queue" "$cycles" "$rounds" > "$work/$arm/out.txt"; then result=pass; else result=fail; fi
  # Rounds that passed are summarised; every failing line is shown.
  grep -c '^rapid-taps: .*PASS$' "$work/$arm/out.txt" | sed 's/$/ rapid-tap rounds passed/'
  grep -v '^rapid-taps: .*PASS$' "$work/$arm/out.txt" | head -20
  case $arm:$result in
    stock:fail | patched:pass) echo "$arm: $result (expected)" ;;
    *) echo "$arm: $result (UNEXPECTED)"; status=1 ;;
  esac
done
exit $status
