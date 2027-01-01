import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockSdkHash, hostedSdkHash, translationBundle } from './translation-build.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const sizeLimit = 25 * 1024 * 1024;
const files = ['README.md', 'runtime-sources.tar.gz', 'SHA256SUMS', 'manifest.json'];
export const sourceAssetNames = ['sources', ...files.map(name => 'sources/' + name)];

const idroidRevision = 'af4437796e318682e0c789e52fd98a85ca2c5f87';
const unkernelRevision = 'e33fa0cd7c874eda0f3d586eb58832b14ccea7b1';
const compilerRevision = '294f21348e98458a950cb2638f836e27114c7e22';
const linuxPortRevision = '60e46a0ea1a9971d8fed50cc9666614ad649a1ab';
const undroidRevision = '306622246db9d315bc8b6bf5f48e9bc8aa5ca476';
const alpineRevision = 'c3ef5d10e6ef6528852c51f0564963e2f8c1be19';
const llvmRevision = 'ca7933e47d3a3451d81e72ac174dcb5aa28b59d1';
const llvmUrl = 'https://raw.githubusercontent.com/llvm/llvm-project/' + llvmRevision;
const codeload = (repo, revision) => `https://codeload.github.com/${repo}/tar.gz/${revision}`;
const alpineUrl = name => 'https://gitlab.alpinelinux.org/api/v4/projects/alpine%2Faports/repository/archive.tar.gz' +
  `?sha=${alpineRevision}&path=main%2F${name}`;

const upstream = [
  { name: 'idroid', revision: idroidRevision, file: 'idroid-af443779.tar.gz', url: codeload('tiann/iDroid', idroidRevision),
    sha256: '840936d24b094531486b676473ae78cea7a70900a978f5f01d4d47134ddfb564',
    gitArchiveHash: '953ca7203a0d37a36af0ffaac66e4600e13fcdc4220b4d5796be9b3f93047306',
    paths: ['CMakeLists.txt', 'LICENSE', 'TRADEMARKS.md', 'kernel', 'scripts/build.sh'] },
  { name: 'unkernel', revision: unkernelRevision, file: 'unkernel-e33fa0c.tar.gz', url: codeload('pithings/unkernel', unkernelRevision),
    sha256: 'b79d64cf90b99daaa9f30f8855abe538df1a27da962289424f4e015031b7e373' },
  { name: 'kwemu', revision: compilerRevision, file: 'unkernel-294f213.tar.gz', url: codeload('pithings/unkernel', compilerRevision),
    sha256: 'b1aa0ffd9abcb2b4357729c86b799cb1c1fa52763106dc029128e39636e778c4',
    paths: ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md', 'src', 'include', 'test', 'build.zig', 'build.zig.zon'] },
  { name: 'linux-port', revision: linuxPortRevision, file: 'unkernel-60e46a0.tar.gz', url: codeload('pithings/unkernel', linuxPortRevision),
    sha256: '63d32ee64efe4863748eb86c3c99b963fb2255227861c43754bb581a091151ea',
    paths: ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md', 'kernel'] },
  { name: 'undroid', revision: undroidRevision, file: 'undroid-3066222.tar.gz', url: codeload('Albermonte/undroid', undroidRevision),
    sha256: 'e32c0bb9ee1be9f8371cd99d2e67fe2bf653e1e25b5605886d7a342a5255aa92',
    paths: ['NOTICE.md', 'LICENSE', 'LICENSES', 'images.json', 'package.json', 'patches', 'docker/kernel-build.Dockerfile'] },
  { name: 'busybox', file: 'busybox-1.37.0.tar.bz2', url: 'https://busybox.net/downloads/busybox-1.37.0.tar.bz2',
    sha256: '3311dff32e746499f4df0d5df04d7eb396382d7e108bb9250e7b519b837043a4' },
  { name: 'musl', file: 'musl-1.2.5.tar.gz', url: 'https://musl.libc.org/releases/musl-1.2.5.tar.gz',
    sha256: 'a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4' },
  { name: 'utmps', file: 'utmps-0.1.3.2.tar.gz', url: 'https://skarnet.org/software/utmps/utmps-0.1.3.2.tar.gz',
    sha256: 'b114d56aecac89c05cb4c0ed33c6388a02114b09de9cce384ab9b8a934698668' },
  { name: 'skalibs', file: 'skalibs-2.14.5.0.tar.gz', url: 'https://skarnet.org/software/skalibs/skalibs-2.14.5.0.tar.gz',
    sha256: 'd8d9ec756b112ab6d4a9896ba0f53aca92559bc90aeaccd53ed8177e6e159764' },
  ...Object.entries({
    busybox: '0598ff6f34d8067a4e6663548961df3f2088f83f9a45810030b9d210ae53ef97',
    musl: '4c44e9160be6d3065d0a7bc0983c44d9a5843fd95970679656bbe86bfdd7309a',
    utmps: 'a163e71ce1e062fc8118b7de1a7b723086daf216012c4b6318e3a112233bff4f',
    skalibs: 'bf0312d70252983fdd9cff3f5b69b2343b6d47761a9e8af8b72b5ad2ee94c1d5',
  }).map(([name, sha256]) => ({ name: 'alpine-' + name, file: `alpine-${name}-c3ef5d1.tar.gz`,
    url: alpineUrl(name), revision: alpineRevision, sha256, strip: 3 })),
  { name: 'llvm-license', file: 'llvm-LICENSE.txt', url: llvmUrl + '/llvm/LICENSE.TXT',
    sha256: '8d85c1057d742e597985c7d4e6320b015a9139385cff4cbae06ffc0ebe89afee', notice: true },
  { name: 'lld-license', file: 'lld-LICENSE.txt', url: llvmUrl + '/lld/LICENSE.TXT',
    sha256: 'f7891568956e34643eb6a0db1462db30820d40d7266e2a78063f2fe233ece5a0', notice: true },
];
const sourceInputs = upstream.map(({ name, file, revision, url, sha256 }) => ({ name, file, revision, url, sha256 }));

const ikernelBuild = {
  revision: idroidRevision,
  ndk: '29.0.14206865',
  androidPlatform: 'android-33',
  abi: 'arm64-v8a',
  buildType: 'RelWithDebInfo',
  normalization: ['--strip-debug', '--remove-section', '.note.gnu.build-id'],
  normalizedSha256: '4fd370b9b22f1c1766fb8e3e84000e7ac3cf4356a4289e508a2488aedf40561f',
  patches: Object.entries({
    'experiments/launchd/fp16.patch': 'd0cfde15f20d4d8c2fc9bc398ef4d3a90fbe6bf8916ecb9a3cb4c7cbeaf08935',
    'experiments/launchd/termination-log.patch': '426e7e2f29c9a36f1264421f5777fd71f5e14d95f39f2bf9d6c530ab189e20eb',
    'experiments/launchd/kwemu-scanout/scanout.patch': 'd1e1f72ecd605e8c0fb3aa9929ef542065dfd1ee8437d879a47594a3777fddcf',
    'experiments/launchd/extra-render-op/scvtf.patch': '045c7fabeac7bba3367a00c111dce00082619513f044b407d2131b131f25dbfd',
    'experiments/launchd/first-boot/parallel/proc-watch.patch': '6ffe87aeb04269a2585d45ee62364dc46ea402bfdaebbc33daa21024e771c22d',
    'experiments/latency/display/display-scale.patch': 'd98cdd986004ba6f98f49474c97f244c853c6baaf8c7491d3c885d8f9384e173',
    'experiments/latency/kevent-wake.patch': '8e24251a3f97d31c0c22481fcb1d84906a35a55e191b9a360df4df97465ac495',
    'experiments/latency/timebase/a15.patch': '05e0817f48ccfc776101c9104f83f63774521ae362a1bd737ceb5186a12d7dc6',
    'experiments/latency/input-delivery/directed-condition.patch': '8edc5483278dd2c415996b6dca3c8608e1e305cd57f999f14559c8729938c3ef',
    'experiments/latency/startup/smc.patch': 'c649e386c969b7996af44a44ad41983717c9a6193b7a0f0c122656798a9cb53c',
    'experiments/latency/hid/hid-fence.patch': '6cc3a82eded909753b53d460e4ef9da36e52bd5b226c788088f719b819eef27f',
  }).map(([path, sha256]) => ({ path: 'unios/' + path, sha256 })),
};

const runtimeAssets = {
  'ikernel': ikernelBuild.normalizedSha256,
  'kernel.wasm': '02e6e2539cfb82c5dd017a073e4e2b5ee50a384fd2a1ba2f68c7e6cc015d027d',
  'base.cpio': '789b41840003ffb31c7d0581c3148325773a4fc69f9bdcca74cc0529e51cb43f',
  'sdk/web.mjs': hostedSdkHash,
  'sdk/_chunks/core.mjs': '955cc9bc1970d561c4d17ce37aa3d8d9ef1813cef623e3a3a28a044dd1899230',
  'sdk/_chunks/rolldown-runtime.mjs': '4b292861a6f77cc1c93684dd21d7538f51ab2bef9620069486d9869ca39f86d5',
  'sdk/_chunks/vk-host.mjs': '31144191d1f426a40633952cde4cca66d71a5c77cc34a6741b12bc51e058561e',
  'sdk/_chunks/vk-shader.mjs': '10fa58e384c1786282a938145f8f36b36bc9b2e70d73c48134b0c0c018afb4e7',
};

const localPaths = [
  'artifacts/GPL-2.0.txt',
  'experiments/clock/build-linux.sh', 'experiments/clock/cntvct.patch', 'experiments/clock/lld-main.cpp',
  'experiments/launchd/kwemu-fp16/cpu.patch',
  'experiments/latency/compiler/upstream/clock-fixture.patch', 'experiments/latency/compiler/guest-next/xtlb.patch',
  'experiments/launchd/kwemu-scanout/scanout.mjs',
  'experiments/launchd/first-boot/clock/generate.py', 'experiments/launchd/first-boot/clock/clock.mjs',
  ...['boot.mjs', 'panel.mjs', 'keyboard.mjs', 'suspend.mjs', 'home-frame.mjs', 'app-bundle.mjs']
    .map(name => 'experiments/boot-ui/' + name),
  ...['index.html', 'hosted.mjs', 'site.css', '_headers', 'sources.html', 'build.mjs', 'source-package.mjs',
    'translation-build.mjs', 'translation-cache.mjs', 'disk.mjs', 'disk-storage.mjs', 'disk-zstd.mjs', 'disk-range.mjs', 'sw.mjs', 'import-folder.mjs', 'source-README.md']
    .map(name => 'experiments/hosted/' + name),
];

const externals = {
  linux: { version: '7.3.8', url: 'https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.3.8.tar.xz',
    sha256: '92e118f37ec9971bb20f91144cc5907fac4af7899f60109681ce2462e0e22eec' },
  llvm: { version: '22.1.8', revision: llvmRevision, url: codeload('llvm/llvm-project', llvmRevision) },
  sdk: { version: '0.3.0-261208-e33fa0c', url: 'https://registry.npmjs.org/unkernel/-/unkernel-0.3.0-261208-e33fa0c.tgz',
    sha256: '0b150f2c66cba963174b7a90ff82a08b4a1e536b022313e19a893f5f78a24926' },
};

async function digest(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > sizeLimit) throw new Error('Expected a regular file within the asset size limit: ' + file);
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function copySource(src, dst) {
  await mkdir(dirname(dst), { recursive: true });
  await cp(src, dst, { recursive: true, verbatimSymlinks: true });
}

async function bundleInput(spec, candidate, scratch, tree) {
  const dst = join(tree, 'upstream', spec.name);
  let strip = spec.strip ?? 1;
  let archive = candidate;
  if ((await lstat(candidate)).isDirectory() && spec.revision && !spec.strip) {
    archive = join(scratch, spec.file);
    execFileSync('git', ['-C', candidate, 'archive', '--format=tar.gz', '--output=' + archive, spec.revision], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    strip = 0;
  } else {
    const checksum = await digest(candidate);
    if (checksum === spec.gitArchiveHash) strip = 0;
    else if (checksum !== spec.sha256) throw new Error('Source checksum mismatch: ' + spec.file);
  }
  if (spec.notice) {
    const notices = join(tree, 'licenses');
    await mkdir(notices, { recursive: true });
    await copyFile(candidate, join(notices, spec.file));
    return;
  }
  const extract = spec.paths ? join(scratch, spec.name) : dst;
  await mkdir(extract, { recursive: true });
  execFileSync('tar', ['-xf', archive, '-C', extract, '--strip-components', String(strip)]);
  for (const name of spec.paths ?? []) await copySource(join(extract, name), join(dst, name));
}

/** Build the public source sidecar after the matching runtime assets are staged. */
export async function packageSources({ runtime, out, idroid, unkernel, undroid,
  cache = process.env.UNIOS_SOURCE_CACHE || join(root, '.build/open-sources') }) {
  if (!runtime || !out) throw new Error('Supply the local runtime and the site output directory.');
  const site = resolve(out);
  for (const [asset, sha256] of Object.entries(runtimeAssets)) {
    if (await digest(join(site, asset)) !== sha256) throw new Error('Unrecognized public runtime asset: ' + asset);
    if (asset === 'ikernel' || asset === 'kernel.wasm') continue;
    const original = asset.replace(/^sdk\//, 'sdk-first-touch-e33fa0c/');
    const inputHash = asset === 'sdk/web.mjs' ? clockSdkHash : sha256;
    if (await digest(join(runtime, original)) !== inputHash) throw new Error('Runtime input checksum mismatch: ' + original);
  }

  const translationAssets = {};
  const derived = translationBundle(await readFile(join(site, 'sdk/web.mjs'), 'utf8'));
  derived.set('translation-cache.mjs', await readFile(join(here, 'translation-cache.mjs')));
  for (const [asset, source] of derived) {
    const expected = createHash('sha256').update(source).digest('hex');
    if (await digest(join(site, asset)) !== expected) throw new Error('Translation asset mismatch: ' + asset);
    translationAssets[asset] = expected;
  }

  const scratch = await mkdtemp(join(dirname(site), '.unios-sources-'));
  try {
    const tree = join(scratch, 'runtime-sources');
    const options = { idroid: idroid || process.env.UNIOS_IDROID_SOURCE, unkernel: unkernel || process.env.UNIOS_UNKERNEL_SOURCE,
      undroid: undroid || process.env.UNIOS_UNDROID_SOURCE };
    for (const spec of upstream) {
      await bundleInput(spec, resolve(options[spec.name] || join(cache, spec.file)), scratch, tree);
    }
    for (const name of localPaths) await copySource(join(root, name), join(tree, 'unios', name));
    for (const { path, sha256 } of ikernelBuild.patches) {
      const source = join(root, path.slice('unios/'.length));
      if (await digest(source) !== sha256) throw new Error('iDroid patch checksum mismatch: ' + path);
      await copySource(source, join(tree, path));
    }
    const manifest = JSON.stringify({ runtimeAssets, translationAssets, ikernelBuild, upstream: sourceInputs, externalSources: externals }, null, 2) + '\n';
    await copyFile(join(here, 'source-README.md'), join(tree, 'README.md'));
    await writeFile(join(tree, 'manifest.json'), manifest);

    const archive = 'runtime-sources.tar.gz';
    execFileSync('tar', ['-czf', join(scratch, archive), '--format=ustar', '-C', scratch, 'runtime-sources'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    await copyFile(join(tree, 'README.md'), join(scratch, 'README.md'));
    await copyFile(join(tree, 'manifest.json'), join(scratch, 'manifest.json'));
    const checksums = [];
    for (const name of [archive, 'README.md', 'manifest.json']) checksums.push(await digest(join(scratch, name)) + '  ' + name);
    await writeFile(join(scratch, 'SHA256SUMS'), checksums.join('\n') + '\n');
    const target = join(site, 'sources');
    await mkdir(target, { recursive: true });
    for (const name of files) await rename(join(scratch, name), join(target, name));
    return target;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--inputs') {
    console.log(JSON.stringify(sourceInputs, null, 2));
  } else {
    const [runtime = process.env.UNIOS_RUNTIME, out = join(root, '.build/site')] = process.argv.slice(2);
    console.log(await packageSources({ runtime, out }));
  }
}
