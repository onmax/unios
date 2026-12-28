import { ZSTDDecoder } from './disk-zstd.mjs';
import { isStreamEntry, readStream, restoreStream, streaming, unitBytes } from './disk-stream.mjs';

export const base = new URL('./', import.meta.url);
export const diskPath = new URL('root.ext4', base);
export const storageName = 'unios-hosted-disk:' + base.pathname;
export const directoryRequest = 'unios-disk-directory';
export const chunkBytes = 1024 * 1024;
export const downloadChannel = 'unios-disk-download';
const chunkName = /^[0-9a-f]{8}\.gz$/;
let database;
let directoryKey;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(storageName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('disk');
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        database = undefined;
      };
      resolve(request.result);
    };
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
  });
  return database;
}

export async function savedMount(key = 'mount') {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction('disk').objectStore('disk').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveMount(mount) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('disk', 'readwrite', { durability: 'strict' });
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
    const store = transaction.objectStore('disk');
    store.put(mount, 'mount');
    store.put(mount.id, 'id');
    store.put(mount.url ?? null, 'location');
  });
}

export async function rawDirectory() {
  directoryKey ??= fingerprint(base.pathname);
  const root = await navigator.storage.getDirectory();
  const disks = await root.getDirectoryHandle('unios-hosted-disks', { create: true });
  return disks.getDirectoryHandle(await directoryKey, { create: true });
}

export async function fingerprint(text) {
  const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function checkExt4(blob) {
  const magic = new Uint8Array(await blob.slice(1080, 1082).arrayBuffer());
  if (blob.size < 2048 || magic[0] !== 0x53 || magic[1] !== 0xef) throw new Error('Expected an ext4 disk image.');
}

async function readGeometry(directory) {
  let manifest;
  try {
    const file = await (await directory.getFileHandle('disk.json')).getFile();
    if (file.size > 16384) throw new Error('Manifest too large');
    manifest = JSON.parse(await file.text());
  } catch (error) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') throw error;
    throw new Error('Expected a prepared directory with a readable disk.json.', { cause: error });
  }
  if (manifest?.version !== 1 || manifest.chunkBytes !== chunkBytes || !Number.isSafeInteger(manifest.size) ||
      manifest.size < 2048 || Math.ceil(manifest.size / chunkBytes) > 2 ** 32 ||
      (manifest.chunkCount !== undefined && (!Number.isSafeInteger(manifest.chunkCount) || manifest.chunkCount < 1))) {
    throw new Error('Unsupported prepared disk geometry.');
  }
  return manifest;
}

export async function inspectDirectory(directory) {
  const { size, chunkCount } = await readGeometry(directory);
  const files = [];
  let batch = [];
  for await (const [name, handle] of directory.entries()) {
    if (!chunkName.test(name)) continue;
    if (handle.kind !== 'file' || Number.parseInt(name, 16) * chunkBytes >= size) {
      throw new Error('Invalid prepared disk chunk: ' + name);
    }
    batch.push(handle);
    if (batch.length < 32) continue;
    files.push(...await Promise.all(batch.map(chunkInfo)));
    batch = [];
  }
  files.push(...await Promise.all(batch.map(chunkInfo)));
  files.sort(([a], [b]) => a.localeCompare(b));
  if (files[0]?.[0] !== '00000000.gz' || (chunkCount !== undefined && files.length !== chunkCount)) {
    throw new Error('Prepared disk chunks are missing. Copy the directory locally with symbolic links dereferenced.');
  }
  const first = await loadChunk(directory, files[0]);
  await checkExt4(new Blob([first]));
  return { size, files };
}

async function chunkInfo(handle) {
  const file = await handle.getFile();
  return [handle.name, file.size, file.lastModified];
}

async function inflate(stream, name) {
  const bytes = new Uint8Array(chunkBytes);
  const reader = stream.pipeThrough(new DecompressionStream('gzip')).getReader();
  let offset = 0;
  try {
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      if (offset + result.value.length > bytes.length) throw new Error('Invalid chunk length: ' + name);
      bytes.set(result.value, offset);
      offset += result.value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (offset !== bytes.length) throw new Error('Invalid chunk length: ' + name);
  return bytes;
}

async function loadChunk(directory, [name, size, modified]) {
  const file = await (await directory.getFileHandle(name)).getFile();
  if (file.size !== size || file.lastModified !== modified) throw new Error('Prepared disk chunk changed: ' + name);
  return inflate(file.stream(), name);
}

export const hostedCachePrefix = 'unios-disk-';

async function cachedBytes(cache, key, download) {
  const hit = await cache.match(key);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const bytes = await download();
  await cache.put(key, new Response(bytes)).catch(error => console.warn('Disk cache write failed', error));
  return bytes;
}

const readaheadBytes = 16 * 1024 * 1024;
const chunkLabel = number => number.toString(16).padStart(8, '0');

const zstd = new ZSTDDecoder();

function unpack(bytes, number) {
  const chunk = zstd.decode(bytes, chunkBytes);
  if (chunk.length !== chunkBytes) throw new Error('Invalid chunk length: ' + chunkLabel(number));
  return chunk;
}

class MissingLayout extends Error {}

async function fetchIndex(cache, root, mount) {
  const index = JSON.parse(new TextDecoder().decode(await cachedBytes(cache, new URL('index.json', root), async () => {
    const response = await fetch(new URL('index.json', root));
    if (response.status === 404) throw new MissingLayout(`Disk layout ${root.pathname} is no longer published.`);
    if (!response.ok) throw new Error(`Disk index unavailable: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  })));
  if (index.version !== 2 || index.codec !== 'zstd' || index.size !== mount.size || index.chunkBytes !== chunkBytes) {
    throw new Error('Hosted disk geometry changed.');
  }
  return index;
}

async function publishedRoot(root) {
  const response = await fetch(new URL('runtime.json', base), { cache: 'no-store' });
  if (!response.ok) return;
  const { disk } = await response.json();
  if (!disk) return;
  const published = new URL(`disk/${disk.id}/${disk.layout}/`, base);
  const sameDisk = new URL('../', published).href === new URL('../', root).href;
  if (sameDisk && published.href !== root.href) return published;
}

async function openLayout(cache, root, mount) {
  try {
    return { root, index: await fetchIndex(cache, root, mount) };
  } catch (error) {
    const published = error instanceof MissingLayout && await publishedRoot(root);
    if (!published) throw error;
    return { root: published, index: await fetchIndex(cache, published, mount) };
  }
}

function layoutReader(index, root, cache, stored, onStored) {
  const count = index.chunks.length / 4;
  const numbers = new Array(count), packs = new Array(count), offsets = new Array(count), lengths = new Array(count);
  const positions = new Map();
  for (let k = 0; k < count; k++) {
    [numbers[k], packs[k], offsets[k], lengths[k]] = index.chunks.slice(4 * k, 4 * k + 4);
    positions.set(numbers[k], k);
  }
  const chunkKey = number => new URL('../zstd/' + chunkLabel(number), root);
  const pending = new Map();

  /** A boot reads in the packed order, a resumed session does not. Fetch ahead in step with what was read just before. */
  function readaheadLimit(k) {
    let bytes = 0;
    while (k-- > 0 && 2 * bytes < readaheadBytes && (pending.has(k) || stored.has(numbers[k]))) bytes += lengths[k];
    return Math.min(readaheadBytes, 2 * bytes);
  }

  function spanEnd(start) {
    const limit = readaheadLimit(start);
    let end = start + 1, bytes = lengths[start];
    while (end < index.boot && packs[end] === packs[start] && !pending.has(end) && !stored.has(numbers[end]) && bytes + lengths[end] <= limit) {
      bytes += lengths[end++];
    }
    return end;
  }

  async function fill(start, end, settlers) {
    const first = offsets[start];
    const total = offsets[end - 1] + lengths[end - 1] - first;
    let next = start;
    try {
      const pack = new URL('p' + String(packs[start]).padStart(5, '0') + '.bin', root);
      const response = await fetch(pack, { cache: 'no-store', headers: { Range: `bytes=${first}-${first + total - 1}` } });
      if (response.status === 404) throw new MissingLayout(`Disk layout ${index.layout} is no longer published.`);
      if (response.status !== 206) throw new Error(`Disk download failed: HTTP ${response.status}`);
      const buffer = new Uint8Array(total);
      const reader = response.body.getReader();
      let filled = 0;
      for (let result = await reader.read(); !result.done; result = await reader.read()) {
        if (filled + result.value.length > total) throw new Error('Disk download was too long.');
        buffer.set(result.value, filled);
        filled += result.value.length;
        for (; next < end && offsets[next] + lengths[next] - first <= filled; next++) {
          const k = next;
          const bytes = buffer.slice(offsets[k] - first, offsets[k] - first + lengths[k]);
          settlers[k - start].resolve(bytes);
          cache.put(chunkKey(numbers[k]), new Response(bytes))
            .then(() => { stored.add(numbers[k]); onStored(); }, error => console.warn('Disk cache write failed', error))
            .finally(() => pending.delete(k));
        }
      }
      if (next < end) throw new Error('Disk download was incomplete.');
    } catch (error) {
      for (; next < end; next++) {
        settlers[next - start].reject(error);
        pending.delete(next);
      }
    }
  }

  function download(start, end = spanEnd(start)) {
    const settlers = [];
    for (let k = start; k < end; k++) {
      const bytes = new Promise((resolve, reject) => settlers.push({ resolve, reject }));
      bytes.catch(() => {});
      pending.set(k, bytes);
    }
    fill(start, end, settlers);
    return pending.get(start);
  }

  function readAhead(k) {
    const limit = 2 * readaheadLimit(k);
    for (let next = k + 1, bytes = 0; next < index.boot && bytes < limit; bytes += lengths[next++]) {
      if (!pending.has(next) && !stored.has(numbers[next])) return download(next);
    }
  }

  return {
    index,
    root,
    has: number => positions.has(number),
    bootProgress() {
      let done = 0, total = 0;
      for (let k = 0; k < index.boot; k++) {
        total += lengths[k];
        if (stored.has(numbers[k])) done += lengths[k];
      }
      return { done, total };
    },
    async read(number, readAheadEnabled) {
      const k = positions.get(number);
      if (!pending.has(k) && stored.has(number)) {
        if (readAheadEnabled) readAhead(k);
        const hit = await cache.match(chunkKey(number));
        if (hit) return unpack(new Uint8Array(await hit.arrayBuffer()), number);
        stored.delete(number);
      }
      const bytes = pending.get(k) ?? download(k, readAheadEnabled ? spanEnd(k) : k + 1);
      if (readAheadEnabled) readAhead(k);
      return unpack(await bytes, number);
    },
  };
}

let download;
function reportDownload() {
  if (!download || download.timer) return;
  download.timer = setTimeout(() => {
    download.timer = undefined;
    download.channel.postMessage(download.progress());
  }, 250);
}

async function remoteChunks(mount) {
  const cache = await caches.open(hostedCachePrefix + mount.id);
  await zstd.init();
  const stored = new Set();
  const { root, index } = await openLayout(cache, new URL(mount.url, base), mount);
  let current = layoutReader(index, root, cache, stored, reportDownload);
  const chunkPrefix = new URL('../zstd/', root).href;
  const indexKey = new URL('index.json', root).href;
  for (const request of await cache.keys()) {
    const label = request.url.startsWith(chunkPrefix) ? request.url.slice(chunkPrefix.length) : '';
    const number = /^[0-9a-f]{8}$/.test(label) ? Number.parseInt(label, 16) : -1;
    if (current.has(number)) stored.add(number);
    else if (request.url !== indexKey && !isStreamEntry(request.url)) await cache.delete(request);
  }
  await restoreStream(cache);
  const reads = new Set();
  globalThis.hostedDiskReads = reads;
  download ??= { channel: new BroadcastChannel(downloadChannel) };
  download.channel.onmessage = reportDownload;
  download.progress = () => ({ id: mount.id, ...current.bootProgress() });
  reportDownload();

  let moving;
  function follow(from) {
    if (current !== from) return Promise.resolve(true);
    moving ??= (async () => {
      const next = await publishedRoot(from.root);
      if (!next) return false;
      current = layoutReader(await fetchIndex(cache, next, mount), next, cache, stored, reportDownload);
      cache.delete(new URL('index.json', from.root)).catch(() => {});
      return true;
    })().finally(() => { moving = undefined; });
    return moving;
  }

  return {
    has: number => current.has(number),
    async load(number, readAheadEnabled) {
      reads.add(number);
      const reader = current;
      try {
        return await reader.read(number, readAheadEnabled);
      } catch (error) {
        if (!(error instanceof MissingLayout) || !await follow(reader)) throw error;
        return current.read(number, readAheadEnabled);
      }
    },
  };
}

export async function openDisk(mount) {
  if (mount.kind === 'raw') {
    const file = await (await (await rawDirectory()).getFileHandle(mount.id)).getFile();
    if (file.size !== mount.size) throw new Error('Imported disk size changed.');
    return (start, end) => file.slice(start, end);
  }
  let chunks;
  if (mount.kind === 'remote') {
    chunks = await remoteChunks(mount);
  } else {
    if ((await readGeometry(mount.directory)).size !== mount.size) throw new Error('Prepared disk geometry changed.');
    const files = new Map(mount.files.map(file => [Number.parseInt(file[0], 16), file]));
    chunks = { has: number => files.has(number), load: number => loadChunk(mount.directory, files.get(number)) };
  }
  const pages = new Map();
  const hole = new Uint8Array(chunkBytes);
  async function part(position, end, readAheadEnabled) {
    const index = Math.floor(position / chunkBytes);
    const offset = position % chunkBytes;
    const length = Math.min(end - position, chunkBytes - offset);
    if (!chunks.has(index)) return hole.subarray(offset, offset + length);
    const streamed = await readStream(position, end);
    if (streamed) return streamed;
    const pending = pages.get(index) ?? chunks.load(index, readAheadEnabled && !streaming());
    pages.delete(index);
    pages.set(index, pending);
    if (pages.size > 32) pages.delete(pages.keys().next().value);
    try {
      return (await pending).subarray(offset, offset + length);
    } catch (error) {
      if (pages.get(index) === pending) pages.delete(index);
      throw error;
    }
  }
  const units = new Set();
  globalThis.hostedUnitReads = units;
  return async (start, end, readAheadEnabled = true) => {
    for (let unit = Math.floor(start / unitBytes); unit * unitBytes < end; unit++) units.add(unit);
    let position = start;
    let first = await part(position, end, readAheadEnabled);
    return new ReadableStream({
      async pull(controller) {
        const bytes = first ?? await part(position, end, readAheadEnabled);
        first = null;
        controller.enqueue(bytes);
        position += bytes.length;
        if (position === end) controller.close();
      },
    });
  };
}
