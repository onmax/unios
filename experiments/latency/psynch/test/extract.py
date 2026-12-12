#!/usr/bin/env python3
"""Copies the psynch condvar functions out of an iDroid kernel/bsd.cpp, verbatim.

Usage: extract.py BSD_CPP > psynch-extracted.inc
"""
import re
import sys

src = open(sys.argv[1]).read().splitlines()


def function(ret_pat, name):
    start = next((i for i, l in enumerate(src) if re.match(rf"^{ret_pat} {name}\(.*\{{$", l)), None)
    if start is None:
        return None
    end = next(i for i in range(start, len(src)) if src[i] == "}")
    return "\n".join(src[start:end + 1])


out = []
for ret_pat, name, req in (
    (r"uint32_t\*", "cv_useq", True),
    (r"Sys", "psynch_cvwait", True),
    (r"Sys", "psynch_cvwake", True),
    (r"Sys", "psynch_cvsignal", False),
):
    body = function(ret_pat, name)
    if body is None:
        if req:
            sys.exit(f"no {name} in {sys.argv[1]}")
        continue
    out.append(f"#define HAVE_{name.upper()} 1")
    out.append(body)

print("\n".join(out))
