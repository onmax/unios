# Competing daemons and the pegged vCPU

## What the profiles show

**The pegged vCPU.** In [worker-profile.json](../../../evidence/hosted/worker-profile.json), the worker for vCPU `0x2` spent 56,466 of 60,779 samples (93%) in `wasm-function[0]`. The other five vCPU workers spent 15–30% there. `wasm-function[0]` is the guest-code dispatch function of the browser executable, so the profile proves that one vCPU executed guest code almost without pause. It cannot name the guest process: the V8 profiler sees no Linux or Darwin PIDs. Linking the pegged vCPU to a guest process needs the guest CPU sampler (`sampleCpu=1`), together with a per-vCPU `/proc/<pid>/stat` field 39 (`processor`) capture over the same window.

**The busy daemons.** In [first-general-profile.json](../first-general-profile.json), while Preferences opened General, the busiest guest processes were IconServices (833 samples), PerfPowerServices (735), Preferences (550), bluetoothd (188) and backboardd (166). During first boot, PerfPowerServices recorded 3,484 samples between the 140 s and 210 s captures ([parallel boot](../../launchd/first-boot/parallel/README.md)). Upstream iDroid [#361](https://github.com/tiann/iDroid/pull/361) (closed) disables `heard`, which reconnects without pause to a pruned `audioaccessoryd`.

## The pruner

[prune-daemons.mjs](prune-daemons.mjs) disables daemons through launchd's own override file on the visitor's **Data** volume. `launchctl disable system/<label>` writes the same file, at `/private/var/db/com.apple.xpc.launchd/disabled.plist` inside the guest. It writes nothing on the System volume and changes no Apple binary or job plist. It refuses a directory that contains `System/Library/LaunchDaemons`, `usr/libexec` or `SystemVersion.plist`.

```sh
node experiments/latency/daemons/prune-daemons.mjs --dry-run --data "$DATA"   # print the plan
node experiments/latency/daemons/prune-daemons.mjs --apply   --data "$DATA" [--label com.apple.x]...
node experiments/latency/daemons/prune-daemons.mjs --restore --data "$DATA"
```

`$DATA` is the root of the Data volume, mounted at `/private/var` in the guest. The default labels:

| Label | Why it can go | Evidence |
|---|---|---|
| `com.apple.PerfPowerServices` | power and performance logging only | 735 samples in first General, 3,484 in a 70 s first-boot window |
| `com.apple.bluetoothd` | the guest has no Bluetooth controller | 188 samples in first General |
| `com.apple.heard` | reconnect loop to a pruned `audioaccessoryd` | iDroid #361 |
| `com.apple.audiomxd` | no audio hardware in the browser guest | burned 1.5–1.9 vCPUs on M4 iOS 24B156 during idle and Settings taps; pruning it (with `iconservicesagent` settled) cut Back 3.66 s → 2.44 s and General 4.46 s → 3.56 s |

IconServices is not on the list. It renders the Home Screen icons, so wait for its first-boot work to finish instead of disabling it. `--label` adds other jobs. The tool reads binary and XML override files and keeps their existing entries. It writes XML. Beside the file, `disabled.plist.unios-prune.json` records each label it set and the label's previous value. `--restore` reverts only those labels: an entry someone else added later survives, and the file is removed only if the pruner created it and nothing else remains in it.

## Tests

`node --test experiments/latency/daemons/prune-daemons.test.mjs` passes 7 of 7: the default list, a dry run that writes nothing, apply/re-apply/restore on an empty Data volume, preserved and restored existing values, a binary override file with a non-ASCII key, refusal of a System volume, and refusal of non-boolean files and bad labels. With `restore`'s deletion of new labels disabled and the System-volume guard disabled, 4 of 7 fail.

## Acceptance on real firmware

The tests show the file is written correctly. They cannot show that launchd on 24B156 honors it before these jobs start, or that iOS keeps working without them. On the M2 Pro:

1. Run `--apply` on a copy of the prepared Data volume and boot it. `launchctl print-disabled system`, or the absence of the processes in `ps`, confirms the three jobs stayed down. Home, Settings and General must still work, and no RunningBoard or watchdog terminations may appear.
2. Compare first General and Back latency, plus guest sampler totals, against the unpruned copy, three trials each.
3. Run `--restore` and boot again to confirm the three daemons return.
