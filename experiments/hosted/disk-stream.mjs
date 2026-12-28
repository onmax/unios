/**
 * The disk blocks iOS reads just after a published session opens, downloaded in that order as one file.
 * stream-pack.mjs writes the files. The service worker answers from here and falls back to the disk's own chunks.
 */
import { ZSTDDecoder } from './disk-zstd.mjs';

export const streamMessage = 'unios-disk-stream';
export const unitBytes = 16384;
const frameBytes = 1024 * 1024;
const frameUnits = frameBytes / unitBytes;
/** A block this many frames ahead of the download is worth waiting for. Farther ones come faster on their own. */
const nearFrames = 4;
const currentKey = new URL('stream-current', import.meta.url);
const zstd = new ZSTDDecoder();
let current;

function streamReader({ units, frames, url }, cache, stored) {
  const positions = new Map(units.map((unit, position) => [unit, position]));
  const frameKey = n => new URL(`${url}/${n}`);
  const pending = new Map();
  const decoded = new Map();
  let reach = 0;

  async function frame(n) {
    const bytes = pending.get(n) ? await pending.get(n).promise : new Uint8Array(await (await cache.match(frameKey(n))).arrayBuffer());
    return zstd.decode(bytes, frameBytes);
  }

  return {
    get downloading() { return reach > 0; },
    /** The rest of the block at `position`, or undefined when the disk's chunks should answer. */
    async read(position, end) {
      const at = positions.get(Math.floor(position / unitBytes));
      const n = Math.floor(at / frameUnits);
      if (at === undefined || (!stored.has(n) && n >= reach)) return;
      const bytes = decoded.get(n) ?? frame(n);
      decoded.delete(n);
      decoded.set(n, bytes);
      if (decoded.size > 32) decoded.delete(decoded.keys().next().value);
      try {
        const start = (at % frameUnits) * unitBytes + position % unitBytes;
        return (await bytes).subarray(start, start + Math.min(end - position, unitBytes - position % unitBytes));
      } catch {
        decoded.delete(n);
        stored.delete(n);
      }
    },
    async download() {
      const lengths = frames.map((length, n) => ({ n, length }));
      for (const { n } of lengths) {
        pending.set(n, Promise.withResolvers());
        pending.get(n).promise.catch(() => {});
      }
      reach = nearFrames;
      try {
        const response = await fetch(url + '.bin', { cache: 'no-store' });
        if (!response.ok) throw new Error(`Disk stream unavailable: HTTP ${response.status}`);
        const reader = response.body.getReader();
        const writes = [];
        let rest = new Uint8Array();
        for (const { n, length } of lengths) {
          const bytes = new Uint8Array(length);
          let filled = 0;
          while (filled < length) {
            if (!rest.length) {
              const { done, value } = await reader.read();
              if (done) throw new Error('Disk stream was incomplete.');
              rest = value;
            }
            const part = rest.subarray(0, length - filled);
            bytes.set(part, filled);
            filled += part.length;
            rest = rest.subarray(part.length);
          }
          pending.get(n).resolve(bytes);
          reach = n + 1 + nearFrames;
          writes.push(cache.put(frameKey(n), new Response(bytes)).then(() => { stored.add(n); pending.delete(n); }));
        }
        await Promise.all(writes);
      } finally {
        reach = 0;
        for (const [n, { reject }] of pending) if (!stored.has(n)) reject(new Error('Disk stream stopped.'));
      }
    },
  };
}

/** Called when the disk opens, so a restarted service worker keeps the blocks it already has. */
export async function restoreStream(cache) {
  const saved = await cache.match(currentKey);
  if (!saved || current) return;
  const index = await saved.json();
  await zstd.init();
  const keys = (await cache.keys()).map(({ url }) => url).filter(url => url.startsWith(index.url + '/'));
  current ??= streamReader(index, cache, new Set(keys.map(url => Number(url.slice(index.url.length + 1)))));
}

/** `url` names the stream without its extension. */
export async function startStream(cache, url) {
  const response = await fetch(url + '.json');
  if (!response.ok) throw new Error(`Disk stream index unavailable: HTTP ${response.status}`);
  const index = { ...await response.json(), url };
  if (index.version !== 1 || index.unitBytes !== unitBytes) throw new Error('Unknown disk stream format.');
  await zstd.init();
  await cache.put(currentKey, new Response(JSON.stringify(index)));
  current = streamReader(index, cache, new Set());
  await current.download();
}

export const streaming = () => Boolean(current?.downloading);
export const readStream = async (position, end) => current?.read(position, end);
export const isStreamEntry = url => url === currentKey.href || /\/stream-[0-9a-f]{16}\/\d+$/.test(url);
