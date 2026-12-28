import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

// Stands in for Unkernel, whose createKernel() also downloads a kernel or initramfs given as a URL.
const sdk = `
  export const loadKernelModule = async url => (await fetch(url)).arrayBuffer();
  export async function createKernel({ kernel, initrd, restore }) {
    await Promise.all([kernel, initrd].filter(source => typeof source === 'string').map(url => fetch(url)));
    await fetch(restore ? '/restored' : '/booted');
    return new Promise(() => {});
  }
  export const encodeSnapshot = ({ ttys }) => new TextEncoder().encode(JSON.stringify({ ttys }));
  export const decodeSnapshot = bytes => ({ ...JSON.parse(new TextDecoder().decode(bytes)), memory: new Uint8Array() });
`;
const html = `<!doctype html><html data-hosted><canvas></canvas><p id="status"></p><details><pre id="log"></pre></details>
  <button id="home"></button><button id="save"></button><button id="suspend"></button><button id="sync"></button>`;
let requests = [];
const server = createServer(async (req, res) => {
  requests.push(req.url);
  server.emit(req.url);
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  // The kernel must not wait for ikernel, the first file boot() reads.
  if (req.url === '/ikernel' && !requests.includes('/kernel.wasm')) await once(server, '/kernel.wasm').catch(() => {});
  res.setHeader('Content-Type', req.url === '/' ? 'text/html' : req.url.endsWith('.mjs') ? 'text/javascript' : 'application/octet-stream');
  if (req.url === '/') return res.end(html);
  if (req.url === '/sdk/web.mjs') return res.end(sdk);
  if (req.url.endsWith('.mjs')) return res.end(await readFile(new URL('..' + req.url, import.meta.url)));
  res.end('data');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
try {
  const page = await browser.newPage();
  const visit = async started => {
    requests = [];
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const reached = once(server, started, { signal: AbortSignal.timeout(10_000) })
      .catch(() => assert.fail(`Stopped before ${started}, after ${requests.join(' ')}`));
    await page.evaluate(async () => {
      const { boot } = await import('/boot.mjs');
      boot({ buildId: 'build', diskId: 'disk', memoryMiB: 1 }, new URLSearchParams({ suspend: 1 }));
    });
    await reached;
    return requests;
  };

  assert((await visit('/booted')).includes('/base.cpio'));

  await page.reload();
  await page.evaluate(async () => {
    const { encodeSnapshot, decodeSnapshot } = await import('/sdk/web.mjs');
    const { openSuspendStore } = await import('/suspend.mjs');
    const pin = JSON.stringify(['build', 1, 2, undefined, null, false, false, null]);
    const store = await openSuspendStore({ diskName: 'idroid-disk', pin, encodeSnapshot, decodeSnapshot });
    const memory = new Uint8Array(1024 * 1024).fill(1);
    const vm = { snapshot: ({ commit }) => commit({ ttys: [{ id: 'session' }], memory }, new AbortController().signal) };
    await store.save(vm, { sessionId: 'session', root: '/ios' });
  });
  assert(!(await visit('/restored')).includes('/base.cpio'), 'A saved session downloaded the initramfs again');
  console.log('PASS the kernel loads beside ikernel, and a saved session skips the initramfs');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
