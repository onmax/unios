// SPDX-License-Identifier: GPL-2.0-or-later
// flatbench (../flatbench, frozen) with per-task JIT thresholds: the same
// workloads, VMs and checksums as flatbench/bench.mjs, with the foreground
// and background programs started through jit-ctl.
//   node bench-bias.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO BIN_DIR JIT_CTL WORKLOAD CPUS TRIALS FG BG
// FG, BG: "none" (no jit-ctl, as bench.mjs), or a threshold for jit-ctl
// --set (0, N, suppress). BG only matters for contention. Prints one JSON
// row per trial and a summary; exits 1 on any checksum mismatch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { flatChecksum, fpChecksum } from '../flatbench/model.mjs';

const [sdk, kernel, initrd, bin, jitCtl, workload, cpuArg, trialArg, fg, bg] = process.argv.slice(2);
if (!['flat', 'contention', 'fp'].includes(workload) || !fg || !bg) {
  throw new Error('Usage: bench-bias.mjs SDK KERNEL BASE_CPIO BIN_DIR JIT_CTL flat|contention|fp CPUS TRIALS FG BG');
}
const cpus = Number(cpuArg), trials = Number(trialArg);
const program = workload === 'fp' ? 'fp' : 'flat';
const elf = await readFile(join(bin, program));
const kernelBytes = await readFile(kernel);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const expected = workload === 'fp' ? fpChecksum() : flatChecksum().checksum.toString(16).padStart(8, '0');
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href);

const wrap = t => (t === 'none' ? '' : `/tmp/jit-ctl --set ${t} -- `);
const background = 4;
const script = {
  flat: `${wrap(fg)}/tmp/w fg`,
  fp: `${wrap(fg)}/tmp/w`,
  contention: `pids=""
    for i in $(seq 1 ${background}); do ${wrap(bg)}/tmp/w bg $i 600000 > /tmp/bg$i.log 2>/dev/null & pids="$pids $!"; done
    sleep 2
    ${wrap(fg)}/tmp/w fg
    kill $pids
    wait 2>/dev/null || true`,
}[workload];

const counters = ['compiled', 'compileMs', 'bytes', 'failed', 'refused', 'freed'];
async function freshJitStats(vm) {
  const started = performance.now(), previous = vm.stats().jit;
  while (performance.now() - started < 10000) {
    await new Promise(r => setTimeout(r, 20));
    const stats = vm.stats();
    if (stats.cpus !== cpus || stats.jit === previous || (cpus > 1 && stats.jitCpus?.length !== cpus)) continue;
    return stats.jitCpus || [stats.jit];
  }
  throw new Error('Timed out waiting for a new worker JIT snapshot');
}
const sum = (before, after) => Object.fromEntries(counters.map(k =>
  [k, after.reduce((s, cpu, i) => s + (cpu[k] ?? 0) - (before[i][k] ?? 0), 0)]));

const results = [];
let failed = false;
for (let trial = 1; trial <= trials; trial++) {
  const vm = await createKernel({
    kernel: resolve(kernel), initrd: resolve(initrd), cpus, memoryMiB: 512, worker: true, jit: true,
    cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive',
    mounts: { '/src': { w: elf, j: await readFile(jitCtl) } },
  });
  try {
    const stage = await vm.exec('/bin/sh', ['-ec', 'cp /src/w /tmp/w && cp /src/j /tmp/jit-ctl && chmod 755 /tmp/w /tmp/jit-ctl']);
    assert.equal(stage.exitCode, 0, stage.stderr);
    const before = await freshJitStats(vm);
    const start = performance.now();
    const run = await vm.exec('/bin/sh', ['-c', script], { timeout: 600000 });
    const wallMs = performance.now() - start;
    const after = await freshJitStats(vm);
    const match = run.stdout.match(/checksum=([0-9a-f]+)(?: calls=(\d+))? elapsed_ns=(\d+)/);
    const ok = run.exitCode === 0 && match?.[1] === expected;
    failed ||= !ok;
    const row = {
      workload, cpus, trial, fg, bg: workload === 'contention' ? bg : null, ok, checksum: match?.[1], expected,
      exitCode: run.exitCode, guestMs: match ? Number(match[3]) / 1e6 : null, wallMs, jit: sum(before, after),
    };
    if (!ok) row.output = { stdout: run.stdout, stderr: run.stderr };
    results.push(row);
    console.log(JSON.stringify(row));
  } finally {
    await vm.stop();
  }
}
const median = values => values.toSorted((a, b) => a - b)[values.length >> 1];
console.log(JSON.stringify({
  summary: workload, cpus, trials, fg, bg: workload === 'contention' ? bg : null, ok: !failed,
  kernelSha256: sha(kernelBytes), elfSha256: sha(elf),
  medianGuestMs: median(results.map(r => r.guestMs ?? Infinity)), medianWallMs: median(results.map(r => r.wallMs)),
  ...Object.fromEntries(counters.map(k => [`median${k[0].toUpperCase()}${k.slice(1)}`, median(results.map(r => r.jit[k]))])),
}));
process.exitCode = failed ? 1 : 0;
