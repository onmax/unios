// SPDX-License-Identifier: GPL-2.0-or-later
// Boots a kernel and checks jit-ctl's prctl contract in the guest.
//   node test-jit-ctl.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO JIT_CTL stock|patched
// stock: the kernel must refuse PR_SET/GET_KW_JIT_THRESHOLD (EINVAL, exit 2).
// patched: the selftest (readback, fork, exec, return form, EINVAL) passes,
// a command run through jit-ctl sees its threshold, and other tasks keep 0.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, kernel, initrd, jitCtl, mode] = process.argv.slice(2);
if (!['stock', 'patched'].includes(mode)) {
  throw new Error('Usage: test-jit-ctl.mjs SDK_NODE_MJS KERNEL_WASM BASE_CPIO JIT_CTL stock|patched');
}
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href);
const vm = await createKernel({
  kernel: resolve(kernel), initrd: resolve(initrd), cpus: 2, memoryMiB: 512, worker: true, jit: true,
  cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive', mounts: { '/src': { j: await readFile(jitCtl) } },
});
const checks = [];
async function check(name, args, expect) {
  const r = await vm.exec('/bin/sh', ['-c', args], { timeout: 60000 });
  const row = { name, exitCode: r.exitCode, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  try {
    expect(r);
    row.ok = true;
  } catch (error) {
    row.ok = false;
    row.error = error.message;
  }
  checks.push(row);
  console.log(JSON.stringify(row));
}
try {
  const stage = await vm.exec('/bin/sh', ['-ec', 'cp /src/j /tmp/jit-ctl && chmod 755 /tmp/jit-ctl']);
  assert.equal(stage.exitCode, 0, stage.stderr);
  if (mode === 'stock') {
    for (const [name, cmd] of [['set refused', '/tmp/jit-ctl --set 2048 -- true'], ['get refused', '/tmp/jit-ctl --get']]) {
      await check(name, cmd, r => {
        assert.equal(r.exitCode, 2);
        assert.match(r.stderr, /Invalid argument/);
      });
    }
  } else {
    await check('selftest', '/tmp/jit-ctl --selftest', r => {
      assert.equal(r.exitCode, 0, r.stderr);
      assert.match(r.stdout, /jit-ctl selftest ok/);
    });
    await check('command sees 2048', '/tmp/jit-ctl --set 2048 -- /tmp/jit-ctl --get', r => {
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout.trim(), '2048');
    });
    await check('shell child sees suppress', "/tmp/jit-ctl --set suppress -- /bin/sh -c '/tmp/jit-ctl --get'", r => {
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout.trim(), '4294967295');
    });
    await check('other tasks keep 0', '/tmp/jit-ctl --get', r => {
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout.trim(), '0');
    });
    await check('bad value refused', '/tmp/jit-ctl --set 0x80000000', r => {
      assert.equal(r.exitCode, 2);
      assert.match(r.stderr, /Invalid argument/);
    });
  }
} finally {
  await vm.stop();
}
const ok = checks.every(c => c.ok);
console.log(JSON.stringify({ summary: 'jit-ctl', mode, ok, passed: checks.filter(c => c.ok).length, total: checks.length }));
process.exitCode = ok ? 0 : 1;
