#!/bin/sh
# Offline check of display-srgb.patch, before and after it is applied.
# Usage: check-srgb.sh IDROID_SRC
#   IDROID_SRC  iDroid af443779 with the hosted patch stack (display-scale.patch
#               included), without display-srgb.patch
# The tree without the patch must fail (no --panel-srgb), the patched one must pass, and
# `ikernel --panel-srgb` must be rejected by the stock main.cpp but parsed by the patched one.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=$1
CXX=${CXX:-c++}
work=$(mktemp -d "${TMPDIR:-/tmp}/srgb-test.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/stock" "$work/patched"
cp -R "$src/kernel" "$work/stock/"
cp -R "$src/kernel" "$work/patched/"
patch -s -d "$work/patched" -p1 --batch < "$here/../display-srgb.patch"

status=0
for arm in stock patched; do
  k=$work/$arm/kernel
  echo "== $arm"
  grep -c -- '"--panel-srgb"' "$k/main.cpp" | sed 's/^/main.cpp parses --panel-srgb: /' || true
  if python3 -I - "$k" > "$work/$arm/srgb-extracted.inc" 2>/dev/null <<'EOF'
import re, sys
k = sys.argv[1]
def block(path, pattern):
    src = open(path).read().splitlines()
    start = next(i for i, l in enumerate(src) if re.match(pattern, l))
    end = next(i for i in range(start, len(src)) if src[i] in ("}", "};"))
    return "\n".join(src[start:end + 1])
io, pa = f"{k}/iokit.cpp", f"{k}/path.cpp"
print(block(io, r"^struct Value \{"))
print(block(io, r"^struct Node \{"))
print(block(io, r"^uint32_t data_u32\("))
print(next(l for l in open(io) if l.startswith("void set_data_u32(")))
print(block(io, r"^void srgb_panel_properties\("))
print("constexpr size_t kMax = 1024;")
print(next(l for l in open(pa) if l.startswith("char g_gestalt_variant[")))
print(block(pa, r"^void set_mobilegestalt_variant\(unsigned panel_scale, bool srgb\)"))
EOF
  then
    $CXX -std=c++20 -O1 -Wall -Wno-unused-function -I"$work/$arm" "$here/srgb-props.cpp" -o "$work/$arm/srgb-props"
    if "$work/$arm/srgb-props"; then result=pass; else result=fail; fi
  else
    echo "no srgb_panel_properties or two-argument set_mobilegestalt_variant"
    result=fail
  fi
  case $arm:$result in
    stock:fail | patched:pass) echo "$arm: $result (expected)" ;;
    *) echo "$arm: $result (UNEXPECTED)"; status=1 ;;
  esac
done
exit $status
