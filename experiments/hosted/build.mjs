import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { packageSources, sourceAssetNames } from './source-package.mjs';
import { translationAssets, translationBundle } from './translation-build.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const runtime = process.argv[2] || process.env.UNIOS_RUNTIME;
if (!runtime) throw new Error('Supply the local runtime directory or set UNIOS_RUNTIME.');
const out = join(root, '.build/site');
const files = new Map();
for (const name of ['index.html', 'hosted.mjs', 'site.css', '_headers', 'sources.html', 'sw.mjs', 'og.png',
  'translation-cache.mjs', 'disk.mjs', 'disk-range.mjs', 'disk-storage.mjs', 'disk-stream.mjs', 'disk-zstd.mjs', 'home-session.mjs', 'import-folder.mjs']) {
  files.set(name, join(here, name));
}
for (const name of ['fonts/onest-latin.woff2', 'fonts/jetbrains-mono-latin.woff2', 'fonts/OFL-Onest.txt', 'fonts/OFL-JetBrainsMono.txt']) {
  files.set(name, join(here, name));
}
for (const name of ['boot.mjs', 'panel.mjs', 'keyboard.mjs', 'suspend.mjs', 'home-frame.mjs', 'app-bundle.mjs']) {
  files.set(name, join(here, '../boot-ui', name));
}
files.set('scanout.mjs', join(here, '../launchd/kwemu-scanout/scanout.mjs'));
files.set('GPL-2.0.txt', join(root, 'artifacts/GPL-2.0.txt'));
files.set('icon.svg', join(root, 'assets/icon.svg'));
files.set('base.cpio', join(runtime, 'base.cpio'));
for (const name of ['web.mjs', '_chunks/core.mjs', '_chunks/rolldown-runtime.mjs', '_chunks/vk-host.mjs', '_chunks/vk-shader.mjs']) {
  files.set('sdk/' + name, join(runtime, 'sdk-first-touch-e33fa0c', name));
}
await mkdir(join(out, 'sdk/_chunks'), { recursive: true });
await mkdir(join(out, 'fonts'), { recursive: true });
// Wrangler publishes everything under out, including files left by previous builds.
const expected = new Set([...files.keys(), ...sourceAssetNames, ...translationAssets, 'ikernel', 'kernel.wasm', 'runtime.json', 'sdk', 'sdk/_chunks', 'fonts']);
for (const name of await readdir(out, { recursive: true })) {
  if (!expected.has(name) || (await lstat(join(out, name))).isSymbolicLink()) throw new Error('Unexpected public asset: ' + name);
}

const runtimeHash = createHash('sha256');
for (const [name, src] of files) {
  await copyFile(src, join(out, name));
  if (name === 'base.cpio' || name.startsWith('sdk/')) runtimeHash.update(await readFile(src));
}
for (const [asset, archive] of [['ikernel', 'hosted-ikernel.gz'], ['kernel.wasm', 'xtlb-kernel.wasm.gz']]) {
  const bytes = gunzipSync(await readFile(join(root, 'artifacts', archive)));
  runtimeHash.update(bytes);
  await writeFile(join(out, asset), bytes);
}
const config = { memoryMiB: 2560, buildId: runtimeHash.digest('hex') };
const cacheHash = createHash('sha256').update(config.buildId).update(await readFile(join(here, 'translation-cache.mjs')));
for (const [asset, source] of translationBundle(await readFile(join(out, 'sdk/web.mjs'), 'utf8'))) {
  cacheHash.update(source);
  await writeFile(join(out, asset), source);
}
config.translationBuildId = cacheHash.digest('hex');
const published = name => readFile(join(root, '.build/disk', name), 'utf8').then(JSON.parse, error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});
const hostedDisk = await published('latest.json');
const session = await published('session.json');
if (hostedDisk) config.disk = { id: hostedDisk.id, layout: hostedDisk.layout, size: hostedDisk.size };
// Saved RAM only runs on the build and disk that produced it.
if (session && session.buildId === config.buildId && session.disk === hostedDisk?.id) {
  config.session = { id: session.id, layout: session.layout, bytes: session.bytes, stream: session.stream };
} else if (session) console.warn('Left out the published session: it belongs to another build or disk. Run pack:session again.');
await writeFile(join(out, 'runtime.json'), JSON.stringify(config) + '\n');
await packageSources({ runtime, out });

const hashes = {};
for (const name of expected) {
  const path = join(out, name);
  const info = await lstat(path);
  if (info.isDirectory()) continue;
  if (!info.isFile() || info.size > 25 * 1024 * 1024) throw new Error('Invalid Cloudflare asset: ' + name);
  hashes[name] = createHash('sha256').update(await readFile(path)).digest('hex');
}
await writeFile(join(root, '.build/hosted-assets.json'), JSON.stringify(hashes, null, 2) + '\n');
console.log(out);
