#!/bin/sh
# Usage: sh test-ikernel-bias.sh IDROID_SRC
# IDROID_SRC is iDroid af443779 after the hosted, HID, and sRGB patches.
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 IDROID_SRC" >&2
  exit 2
fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
source_tree=$(CDPATH='' cd -- "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if grep -q -- '--jit-bias' "$source_tree/kernel/main.cpp" ||
   [ -e "$source_tree/kernel/jit_bias.h" ]; then
  echo 'Expected the tree before ikernel-jit-bias.patch' >&2
  exit 2
fi
if "${CXX:-c++}" -std=c++20 -I "$source_tree/kernel" -c "$here/test-ikernel-bias.cpp" \
    -o "$work/stock.o" > "$work/stock.log" 2>&1; then
  echo 'stock: unexpectedly compiled the JIT bias test' >&2
  exit 1
fi
grep -q 'jit_bias.h' "$work/stock.log"
echo 'stock: --jit-bias unavailable (expected)'

cp -R "$source_tree/kernel" "$work/"
patch --batch --fuzz=0 -s -d "$work" -p1 < "$here/ikernel-jit-bias.patch"
"${CXX:-c++}" -std=c++20 -Wall -Wextra -Werror -I "$work/kernel" \
  "$here/test-ikernel-bias.cpp" -o "$work/test-ikernel-bias"
"$work/test-ikernel-bias"
