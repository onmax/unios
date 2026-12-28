/** Packs the disk blocks named by stream-trace.mjs, in that order, beside the published session. */
import { createHash } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdDecompressSync } from 'node:zlib';
import { unitBytes } from './disk-stream.mjs';

const chunkBytes = 1024 * 1024;
const frameUnits = chunkBytes / unitBytes;
const compress = promisify(zstdCompress);
const options = { params: { [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_checksumFlag]: 1 } };

/** `disk` and `session` are layout directories. Returns the name to publish as session.stream. */
export async function packStream(order, disk, session) {
  const { chunks } = JSON.parse(await readFile(join(disk, 'index.json'), 'utf8'));
  const places = new Map();
  for (let k = 0; k < chunks.length; k += 4) places.set(chunks[k], chunks.slice(k + 1, k + 4));
  const chunkOf = unit => Math.floor(unit * unitBytes / chunkBytes);
  // A chunk the index leaves out is a hole, and the browser knows that without a download.
  const units = order.filter(unit => places.has(chunkOf(unit)));
  const raw = Array.from({ length: Math.ceil(units.length / frameUnits) }, () => Buffer.alloc(chunkBytes));
  const byChunk = Map.groupBy(units.keys(), position => chunkOf(units[position]));
  const packs = new Map();
  try {
    for (const [number, positions] of byChunk) {
      const [pack, offset, length] = places.get(number);
      if (!packs.has(pack)) packs.set(pack, await open(join(disk, `p${String(pack).padStart(5, '0')}.bin`)));
      const { buffer } = await packs.get(pack).read(Buffer.alloc(length), 0, length, offset);
      const chunk = zstdDecompressSync(buffer);
      for (const position of positions) {
        const start = units[position] * unitBytes % chunkBytes;
        chunk.copy(raw[Math.floor(position / frameUnits)], position % frameUnits * unitBytes, start, start + unitBytes);
      }
    }
  } finally {
    await Promise.all([...packs.values()].map(file => file.close()));
  }
  const frames = [];
  while (raw.length) frames.push(...await Promise.all(raw.splice(0, 8).map(frame => compress(frame, options))));
  const bytes = Buffer.concat(frames);
  const index = JSON.stringify({ version: 1, unitBytes, units, frames: frames.map(frame => frame.length) });
  const name = 'stream-' + createHash('sha256').update(bytes).update(index).digest('hex').slice(0, 16);
  await writeFile(join(session, name + '.bin'), bytes);
  await writeFile(join(session, name + '.json'), index);
  return { name, bytes: bytes.length, units: units.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Usage: node experiments/hosted/stream-pack.mjs ORDER_JSON');
  const disks = join(fileURLToPath(new URL('../../.build/disk', import.meta.url)));
  const read = async name => JSON.parse(await readFile(join(disks, name), 'utf8'));
  const [disk, session, order] = [await read('latest.json'), await read('session.json'), JSON.parse(await readFile(process.argv[2], 'utf8'))];
  if (session.disk !== disk.id) throw new Error('The session belongs to another disk.');
  const { name, bytes, units } = await packStream(order, join(disks, disk.id, disk.layout), join(disks, session.id, session.layout));
  await writeFile(join(disks, 'session.json'), JSON.stringify({ ...session, stream: name }) + '\n');
  console.log(`Packed ${units} blocks into ${(bytes / 1e6).toFixed(0)} MB: ${name}`);
}
