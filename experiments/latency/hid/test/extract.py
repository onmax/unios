#!/usr/bin/env python3
"""Copies the HID queue functions out of an iDroid kernel/iokit.cpp, verbatim.

Usage: extract.py IOKIT_CPP > hid-extracted.inc
hid_enqueue must exist. hid_signal, hid_wake and hid_set_notify_port are taken when the
file has them (hid-wake.patch), and HAVE_HID_* says which were found.
"""
import re
import sys

src = open(sys.argv[1]).read().splitlines()


def function(name):
    start = next((i for i, l in enumerate(src) if re.match(rf"^(void|bool) {name}\(.*\{{$", l)), None)
    if start is None:
        return None
    end = next(i for i in range(start, len(src)) if src[i] == "}")
    return "\n".join(src[start:end + 1])


out = []
for name in ("hid_signal", "hid_wake", "hid_enqueue", "hid_set_notify_port"):
    body = function(name)
    if body is None:
        if name == "hid_enqueue":
            sys.exit("no hid_enqueue in " + sys.argv[1])
        continue
    out.append(f"#define HAVE_{name.upper()} 1")
    out.append(body)
# Definitions keep their source order relative to each other, so declare them all first.
decls = [l for l in src if re.match(r"^(void|bool) hid_(signal|wake|enqueue|set_notify_port)\(.*\{$", l)]
print("\n".join(l[:-2] + ";" for l in decls))
print("\n".join(out))
