import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
const origin = 'http://127.0.0.1:19081';

const sdk = String.raw`
export const encodeSnapshot = snapshot => new TextEncoder().encode(JSON.stringify(snapshot));
export const decodeSnapshot = bytes => JSON.parse(new TextDecoder().decode(bytes));
export async function createKernel({ restore }) {
  let output, childOutput, end;
  const warm = new URLSearchParams(location.search).get('warmSetup') === '1';
  const screens = ['home', 'settings', 'general', 'settings', 'home'];
  let step = restore ? screens.length - 1 : 0;
  let rate = restore?.rate ?? 1;
  const packets = [];
  const rates = [];
  const readable = new ReadableStream({ start(controller) { output = controller; } });
  const child = {
    pid: 1, sessionId: 'fixture-session',
    ended: new Promise(resolve => { end = resolve; }),
    output: new ReadableStream({ start(controller) { childOutput = controller; } }),
  };
  const writable = new WritableStream({ write(packet) {
    if (packet.byteLength !== 20) throw new Error('Unexpected panel packet length');
    const bytes = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const words = Array.from({ length: 5 }, (_, i) => bytes.getUint32(i * 4, true));
    packets.push(words);
    if (!warm || step >= screens.length - 1) return;
    const coordinates = [[.616, .695], [.45, .67], [.09, .084]];
    if (step < 3 && words[0] === 0x43544449 && words[2] === 2) {
      if (coordinates[step].some((value, i) => Math.abs(bytes.getFloat32(12 + i * 4, true) - value) > .005)) {
        throw new Error('Unexpected warm setup tap');
      }
      fixture.frame(++step + 1);
    } else if (step === 3 && words[0] === 0x594b4449 && words[3] === 0) {
      fixture.frame(++step + 1);
    }
  } });
  const fixture = window.panelFixture = {
    packets, rates,
    frame(sequence) {
      const width = warm ? 390 : 780, height = warm ? 844 : 1688;
      const frame = new Uint8Array(16 + width * height * 4);
      const header = new DataView(frame.buffer);
      [0x42464449, width, height, sequence].forEach((value, i) => header.setUint32(i * 4, value, true));
      if (warm) {
        frame.set(drawnScreen(screens[step], width, height), 16);
      } else {
        frame.fill(147, 16);
        for (let i = 19; i < frame.length; i += 4) frame[i] = 255;
      }
      output.enqueue(frame);
    },
    disconnect() {
      output?.close();
      output = undefined;
    },
  };
  return {
    memoryMiB: 384,
    exec: async (_, args) => ({ exitCode: 0, stdout: args[0] === '-ec' ? '/ios' :
      'private/var/idroid/home-ready\n1\n' + (step ? 'TASK Preferences 123\nstate S \n' : '') }),
    spawn: async (_, args) => {
      fixture.args = args;
      return child;
    },
    attach: async () => child,
    setGuestClockRate: async next => {
      rates.push(next);
      rate = next;
      return { rate };
    },
    sync: async () => { fixture.synced = true; return true; },
    snapshot: async ({ commit }) => {
      fixture.checkpoint = { rate, screen: screens[step], synced: fixture.synced };
      await commit({ rate, memory: new Uint8Array(65536), ttys: [{ id: child.sessionId }] }, new AbortController().signal);
      childOutput.close();
      end({ exitCode: 0 });
    },
    stop: async () => fixture.disconnect(),
    connect: async () => {
      if (warm) {
        const power = new Uint32Array([0x57504449, 1, 60, 0]);
        output.enqueue(new Uint8Array(power.buffer));
        fixture.frame(step + 1);
      }
      return { readable, writable, close: async () => fixture.disconnect() };
    },
  };
}

function drawnScreen(name, width, height) {
  const source = new OffscreenCanvas(240, 520).getContext('2d');
  source.fillStyle = name === 'home' ? '#17171a' : '#f3f3f7';
  source.fillRect(0, 0, 240, 520);
  if (name === 'home') {
    for (const x of [37, 93, 148, 203]) for (const y of [182, 242, 302, 362, 483]) {
      source.fillStyle = '#ececec';
      source.fillRect(x - 20, y - 20, 40, 40);
      source.fillStyle = '#424242';
      for (let dx = -12; dx <= 12; dx += 4) source.fillRect(x + dx, y - 12, 2, 24);
    }
    source.fillStyle = 'white';
    source.fillRect(100, 430, 40, 3);
  } else {
    source.fillStyle = '#232323';
    const offset = name === 'general' ? 22 : 0;
    for (let y = 85; y < 350; y += 24) source.fillRect(20 + offset, y + offset / 2, 100, 4);
  }
  const canvas = new OffscreenCanvas(width, height).getContext('2d');
  canvas.drawImage(source.canvas, 0, 0, width, height);
  return canvas.getImageData(0, 0, width, height).data;
}
`;

const files = {
  '/boot.mjs': '../boot-ui/boot.mjs',
  '/panel.mjs': '../boot-ui/panel.mjs',
  '/suspend.mjs': '../boot-ui/suspend.mjs',
  '/warm-setup.mjs': '../boot-ui/warm-setup.mjs',
  '/hosted.mjs': './hosted.mjs',
  '/home-frame.mjs': '../boot-ui/home-frame.mjs',
  '/site.css': './site.css',
};

async function open(hosted, query, runtime = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(origin + '/**', async route => {
    const { pathname } = new URL(route.request().url());
    const reply = (body, contentType = 'text/javascript', status = 200) =>
      route.fulfill({ body, contentType, status, headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      } });
    if (pathname === '/') return reply(await readFile(new URL(hosted ? './index.html' : '../boot-ui/index.html', import.meta.url)), 'text/html');
    if (pathname === '/sdk/web.mjs') return reply(sdk);
    if (pathname === '/ikernel') return reply(Buffer.from([0]), 'application/octet-stream');
    if (pathname === '/root.ext4') return reply(Buffer.alloc(512), 'application/octet-stream', 206);
    if (pathname === '/config' || pathname === '/runtime.json') return reply(JSON.stringify({ diskId: 'fixture', memoryMiB: 384, buildId: 'fixture', ...runtime }), 'application/json');
    if (pathname === '/disk.mjs') return reply(`
      export async function registerDiskWorker() {}
      export async function restoreDisk() { return { id: 'fixture', url: '/root.ext4' }; }
      export function importRawDisk() {}
      export function mountChunkDirectory() {}
      export function mountHostedDisk() {}
    `);
    if (pathname === '/import-folder.mjs') return reply('export function importFolder() {}');
    if (!files[pathname]) return route.fulfill({ status: 404 });
    return reply(await readFile(new URL(files[pathname], import.meta.url)),
      pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
  });
  await page.goto(origin + '/?' + new URLSearchParams(query));
  await page.waitForFunction(() => window.panelFixture && !document.querySelector('#home').disabled);
  if (query.warmSetup !== '1') await page.evaluate(() => window.panelFixture.frame(1));
  await page.waitForFunction(() => document.querySelector('#status').textContent.endsWith('Frame 1'));
  const box = await page.locator('canvas').boundingBox();
  const x = Math.round(box.x + box.width / 3), y = Math.round(box.y + box.height / 3);
  return { page, errors, x, y };
}

function pixels(page, save = false) {
  return page.locator('canvas').evaluate((canvas, save) => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    if (save) window.before = data;
    return data.length === window.before.length && data.every((value, index) => value === window.before[index]);
  }, save);
}
const packets = page => page.evaluate(() => window.panelFixture.packets);
const touchTag = 0x43544449, wakeTag = 0x4b574449;

try {
  for (const [query, runtime] of [
    [{}, {}],
    [{}, { hidWake: false }],
    [{ hidWatchdog: '0' }, { hidWake: true }],
  ]) {
    const { page, errors, x, y } = await open(true, { hidWatchdogMs: '30', ...query }, runtime);
    await page.mouse.click(x, y);
    await page.waitForTimeout(120);
    assert.deepEqual((await packets(page)).map(([tag, , phase]) => [tag, phase]), [[touchTag, 0], [touchTag, 2]]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const hosted of [false, true]) {
    const { page, errors, x, y } = await open(hosted, {
      ...(!hosted && { hidWatchdog: '1' }),
      hidWatchdogMs: '180', panelSrgb: '1',
    }, hosted ? { hidWake: true } : {});
    await pixels(page, true);
    await page.evaluate(() => {
      const canvas = document.querySelector('canvas');
      let downAt;
      canvas.addEventListener('pointerdown', () => { downAt = performance.now(); }, { once: true, capture: true });
      document.addEventListener('pointerdown', () => {
        const ripple = document.querySelector('.touch-ripple');
        if (!ripple) return;
        const rect = ripple.getBoundingClientRect();
        const style = getComputedStyle(ripple);
        window.ripple = {
          ms: performance.now() - downAt,
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          pointerEvents: style.pointerEvents,
          visible: rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && Number(style.opacity) > 0,
        };
      }, { once: true });
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    const shown = await page.evaluate(() => window.ripple);
    assert.ok(shown?.visible && shown.ms <= 50, JSON.stringify(shown));
    assert.ok(Math.abs(shown.x - x) <= 1 && Math.abs(shown.y - y) <= 1, JSON.stringify(shown));
    assert.equal(shown.pointerEvents, 'none');
    assert.ok((await page.evaluate(() => window.panelFixture.args)).includes('--panel-srgb'));
    assert.equal(await pixels(page), true);
    await page.mouse.up();
    await page.waitForFunction(tag => window.panelFixture.packets.some(packet => packet[0] === tag), wakeTag, { timeout: 2000 });
    await page.waitForTimeout(200);
    assert.deepEqual((await packets(page)).map(([tag, seq, phase]) => [tag, seq, phase]), [
      [touchTag, 0, 0], [touchTag, 0, 2], [wakeTag, 1, 0],
    ]);
    assert.deepEqual((await packets(page)).at(-1), [wakeTag, 1, 0, 0, 0]);
    assert.match(await page.locator('#log').textContent(), /HID watchdog wake #1/);
    await page.locator('.touch-ripple').waitFor({ state: 'detached' });

    await page.mouse.click(x, y);
    await page.evaluate(() => window.panelFixture.frame(2));
    await page.waitForFunction(() => document.querySelector('#status').textContent.endsWith('Frame 2'));
    await page.waitForTimeout(220);
    assert.deepEqual((await packets(page)).slice(3).map(([tag, , phase]) => [tag, phase]), [
      [touchTag, 0], [touchTag, 2],
    ]);

    await page.mouse.click(x, y);
    await page.evaluate(() => window.panelFixture.disconnect());
    await page.waitForTimeout(220);
    assert.deepEqual((await packets(page)).slice(5).map(([tag, , phase]) => [tag, phase]), [
      [touchTag, 0], [touchTag, 2],
    ]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('Touch ripple ≤50 ms. Stock IDWK: 0. Patched and explicit opt-in IDWK: 1 each. After new frame, disconnect, or opt-out: 0.');

  for (const [jitBias, flag] of [['1', '--jit-bias'], ['4096:4294967295', '--jit-bias=4096:4294967295']]) {
    const { page, errors } = await open(true, { disableAsyncCa: '1', jitBias, panelSrgb: '1' });
    assert.deepEqual(await page.evaluate(() => window.panelFixture.args.slice(-5)),
      ['--panel-srgb', '--guest-env', 'CA_DISABLE_ASYNCHRONOUS=1', flag, '/sbin/launchd']);
    assert.deepEqual(errors, []);
    await page.close();
  }

  const { page: warm, errors } = await open(true, { warmSetup: '1', panelScale: '1', panelSrgb: '1', jitBias: '1' });
  assert.deepEqual(await warm.evaluate(() => window.panelFixture.args.slice(-5)),
    ['--panel-srgb', '--guest-env', 'CA_DISABLE_ASYNCHRONOUS=1', '--jit-bias', '/sbin/launchd']);
  await warm.getByRole('button', { name: 'Resume', exact: true }).waitFor({ timeout: 15_000 });
  assert.deepEqual(await warm.evaluate(() => window.panelFixture.rates), [.125, 1]);
  assert.deepEqual(await warm.evaluate(() => window.panelFixture.checkpoint), { rate: 1, screen: 'home', synced: true });
  const url = new URL(warm.url());
  url.searchParams.set('disableAsyncCa', '1');
  for (const option of ['panelSrgb', 'jitBias', 'disableAsyncCa']) {
    const changed = new URL(url);
    changed.searchParams.set(option, '0');
    await warm.goto(changed.href);
    await warm.getByRole('button', { name: 'Discard saved session and boot' }).waitFor({ timeout: 5000 });
  }
  await warm.goto(url.href);
  await warm.waitForFunction(() => document.querySelector('#speed button[value="1"]').getAttribute('aria-pressed') === 'true', null, { timeout: 10000 });
  await warm.locator('canvas').click();
  assert.deepEqual(await warm.evaluate(() => window.panelFixture.rates), []);
  assert.deepEqual(errors, []);
  console.log('Warm setup navigated Settings → General → Back → Home, flushed, pinned sRGB, async CA and JIT bias, and resumed at 1×.');
} finally {
  await browser.close();
}
