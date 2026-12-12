import { constants, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { observePanel } from './observe.mjs';

const defaultRounds = 10;
const settleMs = 250;

export function measureTap({ input, frames, last, power, confirmedAt }, source, target) {
  const trusted = input.filter(event => event.trusted && event.device === 'touch');
  const down = trusted.find(event => event.type === 'pointerdown');
  const up = trusted.find(event => event.type === 'pointerup' && event.at >= down?.at);
  if (!up) return null;
  const observed = frames.filter(frame => frame.at >= down.at);
  const first = observed.find(frame => frame.screen !== source);
  const destination = observed[observed.findLastIndex(frame => frame.screen !== target) + 1];
  const settled = power === 'on' && last?.screen === target && destination &&
    confirmedAt - destination.at >= settleMs;
  const timing = event => ({
    firstResponseMs: first ? first.at - event.at : null,
    destinationMs: settled ? destination.at - event.at : null,
  });
  return { pointerdown: timing(down), pointerup: timing(up) };
}

const missed = tap => !Number.isFinite(tap?.pointerdown.destinationMs);

function stats(values) {
  if (!values.length) return { median: null, p90: null, max: null };
  values.sort((a, b) => a - b);
  const middle = (values.length - 1) / 2;
  return {
    median: (values[Math.floor(middle)] + values[Math.ceil(middle)]) / 2,
    p90: values[Math.ceil(values.length * .9) - 1],
    max: values.at(-1),
  };
}

export function summarizeTaps(taps) {
  const metric = (event, name) => stats(taps.map(tap => tap?.[event][name]).filter(Number.isFinite));
  return {
    attempts: taps.length,
    misses: taps.filter(missed).length,
    ...Object.fromEntries(['pointerdown', 'pointerup'].map(event => [event, {
      firstResponseMs: metric(event, 'firstResponseMs'),
      destinationMs: metric(event, 'destinationMs'),
    }])),
  };
}

export function passesGate(summary, maxMs) {
  return summary.attempts > 0 && summary.misses === 0 && summary.pointerdown.destinationMs.max <= maxMs;
}

async function tap(page, cdp, source, target, x, y) {
  const canvas = page.locator('canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  const ready = await page.evaluate(source => {
    const p = window.latencyProbe;
    if (p.last?.screen !== source || document.querySelector('canvas').dataset.power !== 'on') return false;
    p.frames = [];
    p.input = [];
    p.recording = true;
    return true;
  }, source);
  if (!ready) return null;
  const point = { x: box.x + x * box.width, y: box.y + y * box.height, radiusX: 2, radiusY: 2, force: 1 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(120);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  try {
    await page.waitForFunction(({ target, settleMs }) => {
      const p = window.latencyProbe;
      const frame = p.frames[p.frames.findLastIndex(frame => frame.screen !== target) + 1];
      return frame && p.last?.screen === target && performance.now() - frame.at >= settleMs;
    }, { target, settleMs }, { timeout: 45_000, polling: 25 });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
  }
  const history = await page.evaluate(() => {
    const p = window.latencyProbe;
    p.recording = false;
    return {
      input: p.input, frames: p.frames, last: p.last, power: document.querySelector('canvas').dataset.power,
      confirmedAt: performance.now(),
    };
  });
  return measureTap(history, source, target);
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      'max-ms': { type: 'string', default: '3000' },
      rounds: { type: 'string', default: String(defaultRounds) },
      'disk-folder': { type: 'string' },
    },
    allowPositionals: true,
  });
  const [url, seed, proof] = positionals;
  if (positionals.length !== 3) {
    throw new Error('Usage: node tapbench.mjs LOOPBACK_URL CLOSED_GENERAL_PROFILE PRIVATE_REFERENCE_DIR [--max-ms 3000] [--rounds 10] [--disk-folder PATH]');
  }
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || !['localhost', '127.0.0.1', 'unios.test'].includes(target.hostname)) {
    throw new Error('Expected an isolated loopback panel URL');
  }
  const maxMs = Number(values['max-ms']);
  if (!Number.isFinite(maxMs) || maxMs <= 0) throw new Error('Expected a positive --max-ms threshold');
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds <= 0) throw new Error('Expected a positive integer --rounds count');
  const references = {};
  for (const name of ['settings', 'general']) {
    references[name] = (await readFile(join(proof, name + '.png'))).toString('base64');
  }
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const args = ['--no-proxy-server', '--host-resolver-rules=MAP unios.test 127.0.0.1'];
  if (process.env.TEST_CERT_SPKI) args.push('--ignore-certificate-errors-spki-list=' + process.env.TEST_CERT_SPKI);
  const profile = await mkdtemp(join(tmpdir(), 'unios-tapbench-'));
  let context;
  try {
    const seedDefault = join(seed, 'Default');
    const storage = await readdir(seedDefault);
    if (!storage.includes('File System')) throw new Error('The seed profile has no suspend storage');
    await mkdir(join(profile, 'Default'));
    for (const name of ['IndexedDB', 'File System'].filter(name => storage.includes(name))) {
      await cp(join(seedDefault, name), join(profile, 'Default', name), {
        recursive: true, mode: constants.COPYFILE_FICLONE,
      });
    }
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM || undefined, args, hasTouch: true, headless: true,
      viewport: { width: 1100, height: 1000 },
    });
    const page = context.pages()[0];
    const cdp = await context.newCDPSession(page);
    page.on('pageerror', error => console.error(error.message));
    await page.addInitScript(observePanel, references);
    const response = await page.goto(target.href);
    if (!response?.ok() || new URL(page.url()).origin !== target.origin) throw new Error('Cannot open the local bench panel');
    if (values['disk-folder']) {
      await page.waitForFunction(() => document.querySelector('#device')?.hidden === false ||
        document.querySelector('#folder')?.disabled === false, null, { timeout: 90_000 });
      const picker = page.locator('#picker');
      if (await picker.isVisible()) {
        const box = await picker.boundingBox();
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await cdp.send('Input.dispatchDragEvent', { type, x: box.x + 30, y: box.y + 30,
            data: { files: [resolve(values['disk-folder'])], items: [], dragOperationsMask: 1 } });
        }
      }
    }
    await page.waitForFunction(() => window.latencyProbe?.last?.screen === 'general' &&
      Boolean(document.querySelector('canvas').dataset.resumedSession), null, { timeout: 120_000 });
    const clock = await page.evaluate(async () => (await import('./boot.mjs')).setGuestSpeed(1));
    if (clock?.rate !== 1) throw new Error('Guest did not confirm 1× clock: ' + JSON.stringify(clock));
    console.log(JSON.stringify({ event: 'restored', clock, rounds, maxMs }));

    const back = [], general = [];
    for (let i = 1; i <= rounds; i++) {
      for (const [action, source, destination, x, y, results] of [
        ['back', 'general', 'settings', .09, .084, back],
        ['general', 'settings', 'general', .45, .67, general],
      ]) {
        const result = await tap(page, cdp, source, destination, x, y);
        results.push(result);
        console.log(JSON.stringify({ event: 'tap', round: i, action, miss: missed(result), ...result }));
      }
    }
    const summary = summarizeTaps([...back, ...general]);
    const passed = passesGate(summary, maxMs);
    console.log(JSON.stringify({
      event: 'summary', maxMs, passed, ...summary, back: summarizeTaps(back), general: summarizeTaps(general),
    }));
    if (!passed) process.exitCode = 1;
  } finally {
    try { await context?.close(); }
    finally { await rm(profile, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
