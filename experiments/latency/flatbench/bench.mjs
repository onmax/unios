// SPDX-License-Identifier: GPL-2.0-or-later
// Runs one flatbench workload in fresh Unkernel VMs and checks its checksum
// against model.mjs. One NDJSON line per trial, then a summary line.
//   node bench.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO BIN_DIR WORKLOAD [CPUS] [TRIALS]
// WORKLOAD: flat (foreground alone), contention (foreground plus four busy
// background processes), fp (compositor/layout FP). Exits 1 on any mismatch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { flatChecksum, fpChecksum } from './model.mjs';

const [sdk, kernel, initrd, bin, workload, cpuArg = '2', trialArg = '3'] = process.argv.slice(2);
if (!['flat', 'contention', 'fp'].includes(workload)) {
  throw new Error('Usage: bench.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO BIN_DIR flat|contention|fp [CPUS] [TRIALS]');
}
const cpus = Number(cpuArg), trials = Number(trialArg);
const program = workload === 'fp' ? 'fp' : 'flat';
const elf = await readFile(join(bin, program));
const kernelBytes = await readFile(kernel);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const expected = workload === 'fp'
  ? fpChecksum()
  : flatChecksum().checksum.toString(16).padStart(8, '0');
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href);

const background = 4;
const script = {
  flat: '/tmp/w fg',
  fp: '/tmp/w',
  // The background processes start first so their blocks are hot when the
  // foreground process begins; the deadline outlasts it and they are killed.
  contention: `pids=""
    for i in $(seq 1 ${background}); do /tmp/w bg $i 600000 > /tmp/bg$i.log & pids="$pids $!"; done
    sleep 2
    /tmp/w fg
    kill $pids
    wait 2>/dev/null || true`,
}[workload];

const counters = ['compiled', 'compileMs', 'bytes', 'failed', 'refused', 'freed'];
// Worker stats publish about every 500 ms; wait for a snapshot newer than the call.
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
    cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive', mounts: { '/src': { w: elf } },
  });
  try {
    const stage = await vm.exec('/bin/sh', ['-ec', 'cp /src/w /tmp/w && chmod 755 /tmp/w']);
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
      workload, cpus, trial, ok, checksum: match?.[1], expected, exitCode: run.exitCode,
      guestMs: match ? Number(match[3]) / 1e6 : null, wallMs, jit: sum(before, after),
      background: workload === 'contention' ? background : 0,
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
  summary: workload, cpus, trials, ok: !failed, kernelSha256: sha(kernelBytes), elfSha256: sha(elf),
  medianGuestMs: median(results.map(r => r.guestMs ?? Infinity)), medianWallMs: median(results.map(r => r.wallMs)),
  medianCompiled: median(results.map(r => r.jit.compiled)), medianCompileMs: median(results.map(r => r.jit.compileMs)),
}));
process.exitCode = failed ? 1 : 0;
