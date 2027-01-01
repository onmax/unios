import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

// Run against the built site, using a synthetic range server instead of a disk image.
const web = await readFile(process.argv[2], 'utf8');
const worker = JSON.parse(web.match(/inlineWorkerUrl\(("const CLOCK.*")\),/)[1]);
const MiB = 1024 * 1024;
const limit = 256;
let requests = 0, failNext = false;
async function fetch(url, { headers }) {
  assert.ok(++requests < 100, 'read is retrying instead of assembling the requested chunks');
  if (failNext) {
    failNext = false;
    throw new Error('simulated network failure');
  }
  const [start, end] = headers.range.slice(6).split('-').map(Number);
  const bytes = new Uint8Array(end - start + 1);
  for (let i = 0; i < bytes.length; i += MiB) bytes.fill((start + i) / MiB % 251, i, i + MiB);
  return new Response(bytes, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${2 * limit * MiB}` } });
}

// C and b are HttpBase and CowDisk in the pinned primary worker.
const [HttpBase, CowDisk] = runInNewContext(worker + ';[C,b]', {
  fetch, URL, Blob, TextDecoder, TextEncoder, AbortController, setTimeout, clearTimeout, performance, crypto, console,
  addEventListener() {}, postMessage() {},
});
const base = await HttpBase.open('https://example.org/root.ext4?disk=hosted-0123456789abcdef',
  { chunkSize: MiB, prefetch: false, readAhead: 0 });
const disk = new CowDisk(base);
await disk.write(0, [Uint8Array.of(42)]);
const [large, overlap] = await Promise.all([
  base.read(512, (limit + 2) * MiB),
  base.read((limit - 1) * MiB, 2 * MiB),
]);
for (let i = 0; i < limit + 2; i++) assert.equal(large[i * MiB], i % 251);
assert.equal(large.at(-1), (limit + 2) % 251);
assert.equal(overlap[0], (limit - 1) % 251);
assert.equal(overlap.at(-1), limit % 251);
assert.equal(base.chunks.size * base.chunkSize, limit * MiB, 'unexpected cache size after reads settled');
const before = requests;
assert.equal(base.read((limit + 2) * MiB, 1)[0], (limit + 2) % 251);
assert.equal(requests, before);
failNext = true;
await assert.rejects(base.read(0, 1), /simulated network failure/);
assert.equal((await base.read(0, 1))[0], 0);
assert.equal(requests, before + 2);
assert.ok(base.chunks.size * base.chunkSize <= limit * MiB);
const result = new Uint8Array(1);
await disk.read(0, [result]);
assert.equal(result[0], 42);
console.log('Hosted disk cache passed');
