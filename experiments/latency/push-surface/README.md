# The `push_surface` assertion on Home

On the way Home from an app, backboardd aborts on `Assertion failed: (found != slist->end ()), function push_surface, file ogl-context.cpp, line 1309`. RunningBoard then terminates the foreground app and SpringBoard. [Guest assertion](../../../evidence/launchd/first-boot/home-assertion.log) · [Settings navigation](../../../evidence/launchd/settings-navigation.log) · [RESEARCH.md](../../../RESEARCH.md) item 4

## Findings

- **The assertion is in Apple's code, not iDroid's.** `ogl-context.cpp` belongs to QuartzCore's software OpenGL renderer (`CA::OGL`) inside backboardd. Neither the pinned iDroid `af443779` nor upstream `tiann/iDroid` `0c561efe` has a file or symbol with that name. No ikernel patch can fix the assertion inside QuartzCore.
- **Upstream iDroid avoids the code path.** Commit [`77df9aa7`](https://github.com/tiann/iDroid/commit/77df9aa79fd28606b878ae42e9a48eb05e0900b0) (#202, 10 December 2026) changed `app/src/dev/idroid/panel/Kernel.java`. When a phone has no GPU, it now passes `--guest-env CA_DISABLE_ASYNCHRONOUS=1`. Its comment places the abort under `CA::OGL::AsynchronousNode::retain_surface`, and says it depends on timing. On a Pixel 6 whose shared cache traps on a few PAC instructions, the abort happens every time, but not when the same phone is kept busy. Without Core Animation's asynchronous layers, the path is not taken.
- **The pinned ikernel already supports the flag.** af443779 parses `--guest-env NAME=VALUE`, up to 16 of them (`kernel/main.cpp:96`). `kernel/proc.cpp:150-160` adds them to every guest program's environment, a later entry replacing an earlier one with the same name. UniOS passes no `--guest-env` today. `experiments/boot-ui/boot.mjs:458` spawns `/tmp/ikernel` with `args` and `/sbin/launchd`.

## Recommended change (outside this directory)

Add `--guest-env CA_DISABLE_ASYNCHRONOUS=1` to the ikernel arguments of every software-rendered boot, in `boot-ui/boot.mjs` and the hosted runtime. It needs no new ikernel build. Saved sessions should include it in their pinned arguments, because a restored backboardd keeps the environment it started with.

What it costs is unmeasured. Asynchronous layers move some layer drawing off the main thread. Disabling them may add main-thread work to Preferences and SpringBoard, so measure Back and General latency with and without the variable.

## Acceptance on real firmware

1. Boot with `--guest-env CA_DISABLE_ASYNCHRONOUS=1` and confirm the variable in a guest process's environment: `--log load` prints the spawn environment, or read `/proc/<pid>/environ` on the Linux side.
2. Repeat General → Home 10 times. Pass when no `push_surface` assertion appears and SpringBoard and backboardd keep their Linux PIDs. The control without the variable reproduced the assertion on the four-vCPU and two-vCPU first-boot trials.
3. Compare the medians of Back and General against the control. A slowdown above 10% is a trade-off to report, not a failure of the fix.
