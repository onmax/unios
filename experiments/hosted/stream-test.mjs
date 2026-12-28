/** Packs a small disk and a stream of its blocks, then reads both in a browser while the stream arrives slowly, stops, or is missing. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { packStream } from './stream-pack.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const scratch = await mkdtemp(join(tmpdir(), 'unios-stream-test-'));
const [chunkBytes, unitBytes, count, hole] = [1024 * 1024, 16384, 12, 5];
const disk = Buffer.alloc(count * chunkBytes);
for (let i = 0; i < disk.length; i += 4) disk.writeUInt32LE(Math.imul(i, 0x9e3779b1) >>> (i % 7), i);
disk.fill(0, hole * chunkBytes, (hole + 1) * chunkBytes);
const layout = join(scratch, 'disk/d/l');
await mkdir(layout, { recursive: true });
const chunks = [], packed = [];
let offset = 0;
for (let number = 0; number < count; number++) {
  if (number === hole) continue;
  const bytes = zstdCompressSync(disk.subarray(number * chunkBytes, (number + 1) * chunkBytes));
  chunks.push(number, 0, offset, bytes.length);
  packed.push(bytes);
  offset += bytes.length;
}
await writeFile(join(layout, 'p00000.bin'), Buffer.concat(packed));
await writeFile(join(layout, 'index.json'), JSON.stringify({ version: 2, codec: 'zstd', layout: 'l', size: disk.length, chunkBytes, boot: chunks.length / 4, chunks }));
// Every second block from the end, so 6 frames hold blocks from everywhere. Chunk 5 is a hole.
const order = Array.from({ length: count * 32 }, (_, i) => 2 * (count * 32 - 1 - i));
const { name, units } = await packStream(order, layout, layout);
assert.equal(units, (count - 1) * 32);
const { frames } = JSON.parse(await readFile(join(layout, name + '.json')));

let mode = 'whole', requests = [], release;
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/') return res.setHeader('Content-Type', 'text/html').end('<title>Disk stream</title>');
  try {
    if (!pathname.startsWith('/disk/')) return res.setHeader('Content-Type', 'text/javascript').end(await readFile(new URL('.' + pathname, import.meta.url)));
    const bytes = await readFile(join(scratch, pathname));
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (range) {
      requests.push(range[0]);
      return res.writeHead(206).end(bytes.subarray(Number(range[1]), Number(range[2]) + 1));
    }
    if (!pathname.endsWith('.bin') || mode === 'whole') return res.end(bytes);
    if (mode === 'missing') return res.writeHead(404).end();
    res.write(bytes.subarray(0, frames[0] + 100));
    release = () => mode === 'cut' ? res.destroy() : res.end(bytes.subarray(frames[0] + 100));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, headless: true });

async function visit(next, context) {
  mode = next;
  requests = [];
  release = undefined;
  const page = await (context ?? await browser.newContext()).newPage();
  await page.goto(url);
  await page.evaluate(async ({ size, stream, start }) => {
    const [{ openDisk }, { startStream }] = await Promise.all([import('/disk-storage.mjs'), import('/disk-stream.mjs')]);
    const read = await openDisk({ kind: 'remote', id: 'test', url: '/disk/d/l/', size });
    window.read = async (from, to) => {
      const bytes = new Uint8Array(await new Response(await read(from, to)).arrayBuffer());
      return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
    };
    if (start) window.stream = startStream(await caches.open('unios-disk-test'), stream).then(() => 'done', error => error.message);
  }, { size: disk.length, stream: `${url}disk/d/l/${name}`, start: Boolean(next) });
  return page;
}
const { hash } = await import('node:crypto');
async function check(page, from, to) {
  assert.equal(await page.evaluate(([a, b]) => window.read(a, b), [from, to]), hash('sha256', disk.subarray(from, to), 'base64'), `${from}-${to}`);
}
const last = order[0] * unitBytes;
async function checkAll(page) {
  await check(page, 0, disk.length);
  await check(page, last + 5000, last + unitBytes + 9000);
  await check(page, hole * chunkBytes - 100, (hole + 1) * chunkBytes + 100);
}
try {
  let page = await visit('whole');
  assert.equal(await page.evaluate(() => window.stream), 'done');
  await check(page, last, last + unitBytes);
  assert.deepEqual(requests, [], 'A streamed block must not download its chunk');
  await checkAll(page);

  // A restarted service worker has only the cache.
  const again = await visit(undefined, page.context());
  await check(again, last, last + unitBytes);
  assert.deepEqual(requests, []);
  await checkAll(again);

  page = await visit('slow');
  await page.waitForFunction(() => window.read);
  while (!release) await page.waitForTimeout(20);
  await check(page, last, last + unitBytes);
  const second = page.evaluate(([a, b]) => window.read(a, b), [order[64] * unitBytes, (order[64] + 1) * unitBytes]);
  assert.equal(await Promise.race([second, page.waitForTimeout(300).then(() => 'waiting')]), 'waiting', 'The next frame is worth waiting for');
  assert.deepEqual(requests, []);
  await check(page, order.at(-1) * unitBytes, (order.at(-1) + 1) * unitBytes);
  assert.equal(requests.length, 1, 'A block far down the stream comes from its own chunk');
  release();
  await second;
  assert.equal(await page.evaluate(() => window.stream), 'done');
  await checkAll(page);

  for (const broken of ['cut', 'missing']) {
    page = await visit(broken);
    if (broken === 'cut') {
      while (!release) await page.waitForTimeout(20);
      const waiting = check(page, order[64] * unitBytes, (order[64] + 1) * unitBytes);
      release();
      await waiting;
    }
    assert.notEqual(await page.evaluate(() => window.stream), 'done');
    await checkAll(page);
  }
  console.log('Disk stream test passed.');
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
  await rm(scratch, { recursive: true, force: true });
}
