// SPDX-License-Identifier: GPL-2.0-or-later
// Runs ./half (half.c) in fresh 2-vCPU VMs and prints one JSON row per trial
// and a summary with the median guest ms. JIT "off" runs every instruction
// in kwemu's interpreter, the reference the JIT's fast paths must match.
//   node bench-half.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO HALF_ELF TRIALS [on|off]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, kernel, initrd, elfPath, trialArg, jitArg = 'on'] = process.argv.slice(2);
if (!sdk || !kernel || !initrd || !elfPath || !trialArg) {
  throw new Error('Usage: bench-half.mjs SDK KERNEL BASE_CPIO HALF_ELF TRIALS [on|off]');
}
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href);
const elf = await readFile(elfPath);
const kernelBytes = await readFile(kernel);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const jit = jitArg !== 'off';
const rows = [];
for (let trial = 1; trial <= Number(trialArg); trial++) {
  const vm = await createKernel({
    kernel: resolve(kernel), initrd: resolve(initrd), cpus: 2, memoryMiB: 512, worker: true, jit,
    cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive',
    mounts: { '/src': { h: elf } },
  });
  try {
    const stage = await vm.exec('/bin/sh', ['-ec', 'cp /src/h /tmp/h && chmod 755 /tmp/h']);
    assert.equal(stage.exitCode, 0, stage.stderr);
    const run = await vm.exec('/tmp/h', [], { timeout: 600000 });
    const m = run.stdout.match(/checksum=([0-9a-f]+) fpsr=([0-9a-f]+) elapsed_ns=(\d+)/);
    const row = { trial, jit, exitCode: run.exitCode, checksum: m?.[1], fpsr: m?.[2], guestMs: m ? Number(m[3]) / 1e6 : null };
    if (!m) row.output = { stdout: run.stdout, stderr: run.stderr };
    rows.push(row);
    console.log(JSON.stringify(row));
  } finally {
    await vm.stop();
  }
}
const ms = rows.map(r => r.guestMs).filter(x => x != null).sort((a, b) => a - b);
const sums = [...new Set(rows.map(r => `${r.checksum}/${r.fpsr}`))];
console.log(JSON.stringify({
  summary: true, kernel: sha(kernelBytes).slice(0, 12), elf: sha(elf).slice(0, 12), jit,
  medianGuestMs: ms[Math.floor(ms.length / 2)] ?? null, trials: ms, results: sums, consistent: sums.length === 1,
}));
process.exit(rows.every(r => r.exitCode === 0 && r.checksum) && sums.length === 1 ? 0 : 1);
