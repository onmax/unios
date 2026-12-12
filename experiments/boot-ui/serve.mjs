import http from 'node:http';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { diskIdentity, openChunkDisk } from '../launchd/chunk-disk.mjs';

const [sdk, kernel, initrd, ikernel, disk] = process.argv.slice(2);
if (!disk) throw new Error('Usage: node serve.mjs SDK_DIST KERNEL_WASM BASE_CPIO IKERNEL ROOT_EXT4');
const dir = path.dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', path.join(dir, 'index.html')], ['/boot.mjs', path.join(dir, 'boot.mjs')],
  ['/panel.mjs', path.join(dir, 'panel.mjs')], ['/kernel.wasm', kernel],
  ['/base.cpio', initrd], ['/ikernel', ikernel], ['/root.ext4', disk],
  ['/suspend.mjs', path.join(dir, 'suspend.mjs')],
  ['/warm-setup.mjs', path.join(dir, 'warm-setup.mjs')], ['/home-frame.mjs', path.join(dir, 'home-frame.mjs')],
  ['/scanout.mjs', path.join(dir, '../launchd/kwemu-scanout/scanout.mjs')],
]);
const diskStat = await stat(disk);
let chunkDisk;
if (diskStat.isDirectory()) {
  chunkDisk = await openChunkDisk(disk);
} else if (!diskStat.isFile()) {
  throw new Error('Expected ext4 file or compressed image directory: ' + disk);
}
const diskSize = chunkDisk?.size ?? diskStat.size;
// A macOS volume can acquire a different device number after reboot.
const originDevice = Number(process.env.DISK_ORIGIN_DEV ?? diskStat.dev);
const diskId = diskIdentity(diskStat, diskSize, originDevice);
const memoryMiB = Number(process.env.RAM_MIB || 2048);
if (!Number.isSafeInteger(memoryMiB) || memoryMiB <= 0) throw new Error('RAM_MIB must be a positive integer');
for (const file of [...files.values(), path.join(sdk, 'web.mjs')].filter(file => file !== disk)) {
  if (!(await stat(file)).isFile()) throw new Error('Expected file: ' + file);
}

const build = createHash('sha256');
for (const file of [kernel, initrd, ikernel, path.join(sdk, 'web.mjs'), path.join(sdk, '_chunks/core.mjs')]) {
  const part = createHash('sha256');
  for await (const chunk of createReadStream(file)) part.update(chunk);
  build.update(part.digest());
}
const buildId = build.digest('hex');

async function* readDiskRange(start, end) {
  for (let position = start; position <= end;) {
    const bytes = Buffer.allocUnsafe(Math.min(1024 * 1024, end - position + 1));
    const { bytesRead } = await chunkDisk.read(bytes, 0, bytes.length, position);
    if (!bytesRead) throw new Error('Short chunk-disk read at ' + position);
    yield bytes.subarray(0, bytesRead);
    position += bytesRead;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== '127.0.0.1:' + server.address().port) return res.writeHead(403).end();
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
    const name = new URL(req.url, 'http://127.0.0.1').pathname;
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    if (name === '/config') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ memoryMiB, diskId, buildId, initializing: process.env.UNIOS_SETUP === '1' }));
    }
    const asset = files.get(name) || (/^\/sdk\/(?:_chunks\/)?[\w-]+\.mjs$/.test(name) && path.join(sdk, name.slice(5)));
    if (!asset) return res.writeHead(404).end();
    const size = name === '/root.ext4' ? diskSize : (await stat(asset)).size;
    res.setHeader('Content-Type', name === '/' ? 'text/html; charset=utf-8' : name.endsWith('.mjs') ? 'text/javascript' : name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
    if (name === '/kernel.wasm' && kernel.endsWith('.gz')) res.setHeader('Content-Encoding', 'gzip');
    let start = 0, end = size - 1;
    if (name === '/root.ext4') {
      res.setHeader('ETag', '"' + diskId + '"');
      res.setHeader('Accept-Ranges', 'bytes');
      if (req.method === 'GET' || req.headers.range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        start = match ? Number(match[1]) : -1;
        end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (start < 0 || start > end) return res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      }
    }
    res.setHeader('Content-Length', end - start + 1);
    if (req.method === 'HEAD') return res.end();
    const input = name === '/root.ext4' && chunkDisk ? Readable.from(readDiskRange(start, end)) : createReadStream(asset, { start, end });
    await pipeline(input, res);
  } catch (e) {
    if (!res.headersSent && !res.destroyed) res.writeHead(e.code === 'ENOENT' ? 404 : 500).end();
    else res.destroy();
  }
});
server.on('close', () => chunkDisk?.close());
server.listen(Number(process.env.PORT ?? 8080), '127.0.0.1', () => {
  console.log('http://127.0.0.1:' + server.address().port + '/');
});
