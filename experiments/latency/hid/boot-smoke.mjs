// Boots the hosted kernel.wasm and base.cpio in Unkernel under Node, then runs an ikernel
// on the repository's freestanding smoke fixture (experiments/guest.S + fixture.py): the
// guest prints a word and exits 0 through the BSD traps. Also checks that the ikernel
// rejects an unknown option with its usage, so the --panel-* options it lists are visible.
//
// Usage: node boot-smoke.mjs UNKERNEL_NODE_MJS KERNEL_WASM BASE_CPIO IKERNEL FIXTURE_ROOT [IKERNEL_ARGS...]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [sdk, kernel, initrd, ikernel, root, ...extraArgs] = process.argv.slice(2)
if (!root) throw new Error('usage: boot-smoke.mjs UNKERNEL_NODE_MJS KERNEL_WASM BASE_CPIO IKERNEL FIXTURE_ROOT [IKERNEL_ARGS...]')
const { createKernel } = await import(pathToFileURL(resolve(sdk)).href)
const files = {
  ikernel: await readFile(ikernel),
  dyld: await readFile(`${root}/usr/lib/dyld`),
  probe: await readFile(`${root}/probe`),
  cache: await readFile(`${root}/System/Cryptexes/OS/System/Library/Caches/com.apple.dyld/dyld_shared_cache_arm64e`),
}
const started = Date.now()
const vm = await createKernel({
  kernel: resolve(kernel),
  initrd: resolve(initrd),
  cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive',
  cpus: 2,
  memoryMiB: 384,
  worker: true,
  mounts: { '/f': files },
})
const sh = async script => {
  const r = await vm.exec('/bin/sh', ['-c', script], { timeout: 120000 })
  return { ...r, out: `${r.stdout}${r.stderr}` }
}
try {
  const setup = await sh(`set -e
    r=/tmp/root; mkdir -p $r/usr/lib $r/System/Cryptexes/OS/System/Library/Caches/com.apple.dyld /tmp/s
    cp /f/ikernel /tmp/ikernel; chmod 755 /tmp/ikernel
    cp /f/dyld $r/usr/lib/dyld; cp /f/probe $r/probe
    cp /f/cache $r/System/Cryptexes/OS/System/Library/Caches/com.apple.dyld/dyld_shared_cache_arm64e
    uname -sm`)
  assert.equal(setup.exitCode, 0, setup.out)
  console.log(`linux up in ${Date.now() - started} ms: ${setup.stdout.trim()}`)
  const usage = await sh('/tmp/ikernel --no-such-option 2>&1; echo "exit $?"')
  const options = usage.out.match(/\[--panel-[^\]]*\]/g) || []
  console.log(`ikernel usage: ${usage.out.trim().split('\n').at(-1)}; panel options ${options.join(' ')}`)
  assert.match(usage.out, /exit 2$/m)
  const run = await vm.exec('/tmp/ikernel', ['--root', '/tmp/root', '--scratch', '/tmp/s', '--panel-port', '0', ...extraArgs, '/probe'], { timeout: 120000 })
  const runOut = `${run.stdout}${run.stderr}`.trim()
  console.log(`smoke guest: ${JSON.stringify(runOut)} (exit ${run.exitCode})`)
  assert.equal(run.exitCode, 0, `the smoke guest exited ${run.exitCode}: ${runOut}`)
  console.log('BOOT OK')
} finally {
  await vm.stop()
}
