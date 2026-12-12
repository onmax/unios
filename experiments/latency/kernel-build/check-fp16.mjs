// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the FP16 fixture (experiments/launchd/fp16-test, built for Linux by
// ../flatbench/build.sh) with the JIT on and off and requires stdout to match
// the native Apple ARM64 transcript byte for byte.
//   node check-fp16.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO FP16_TEST_ELF NATIVE_LOG
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, kernel, initrd, elf, native] = process.argv.slice(2);
if (!native) throw new Error('Usage: check-fp16.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO FP16_TEST_ELF NATIVE_LOG');
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href);
const expected = await readFile(native, 'utf8');
let failed = false;
for (const jit of [true, false]) {
  const vm = await createKernel({
    kernel: resolve(kernel), initrd: resolve(initrd), cpus: 2, memoryMiB: 384, worker: true, jit,
    cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive', mounts: { '/src': { t: await readFile(elf) } },
  });
  try {
    const run = await vm.exec('/bin/sh', ['-c', 'cp /src/t /tmp/t && chmod 755 /tmp/t && /tmp/t'], { timeout: 120000 });
    const same = run.exitCode === 0 && run.stdout === expected && run.stderr === '';
    failed ||= !same;
    console.log(`JIT ${jit ? 'on' : 'off'}: exit=${run.exitCode} ${run.stdout.trim().split('\n').at(-1)} native-match=${same}`);
    if (!same) console.log(run.stdout, run.stderr);
  } finally {
    await vm.stop();
  }
}
assert.ok(!failed, 'FP16 fixture differs from the native transcript');
