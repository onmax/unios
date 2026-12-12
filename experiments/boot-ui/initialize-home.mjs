import { sampleFrame } from './home-frame.mjs';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const SAMPLE_MS = 5000;
const FINISH_MS = 150_000;

async function bounded(operation, milliseconds, message) {
  if (milliseconds <= 0) throw new Error(message);
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHome(page, url, bootMs) {
  const deadline = performance.now() + bootMs;
  let status = 'Opening boot panel', previous, nextProgress = 0, woke = false, pageError;
  page.on('pageerror', error => { pageError ??= error; });
  const withinBoot = operation => bounded(operation, deadline - performance.now(),
    `Home did not initialize before the boot deadline (${status})`);
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: Math.min(30000, bootMs) });
  if (!response?.ok()) throw new Error(`Cannot load iOS boot panel (HTTP ${response?.status() ?? 'no response'})`);
  if (new URL(page.url()).origin !== url.origin) throw new Error('iOS boot panel redirected to a different origin');
  const scale = Number(url.searchParams.get('panelScale') ?? 3);

  for (;;) {
    if (pageError) throw pageError;
    const panel = await withinBoot(() => page.evaluate(sampleFrame, scale));
    status = panel.status;
    if (/^(Boot failed|ikernel ended|Panel error|Cannot read saved session|Saved session |Resume failed)/.test(status)) {
      throw new Error(status);
    }
    const report = await withinBoot(() => page.evaluate(async () => (await import('/boot.mjs')).inspectBoot()));
    if (pageError) throw pageError;
    if (report.exitCode != null && report.exitCode !== 0) {
      throw new Error(`Guest startup inspection failed (exit ${report.exitCode}): ${report.stderr.trim()}`);
    }
    const output = report.stdout ?? '';
    const ready = /^private\/var\/idroid\/home-ready\r?\n1\r?$/m.test(output);
    const springboard = /^TASK SpringBoard (\d+)\r?\nstate [^ZX ] /m.exec(output)?.[1];
    const backboardd = /^TASK backboardd (\d+)\r?\nstate [^ZX ] /m.exec(output)?.[1];
    const current = ready && springboard && backboardd && panel.home ? `${springboard}/${backboardd}` : undefined;
    if (current && current === previous) return;
    previous = current;

    if (performance.now() >= nextProgress) {
      const grid = panel.rows ? `, icon rows ${panel.rows.join('/')}, dock ${panel.dock}` : '';
      console.log(`${status} (startup ${ready ? 'finished' : 'pending'}${grid})`);
      nextProgress = performance.now() + 30_000;
    }
    if (ready && !woke && status.startsWith('Panel off') &&
        await withinBoot(() => page.locator('#home').isEnabled())) {
      await withinBoot(() => page.locator('#home').click());
      woke = true;
    }
    await sleep(Math.min(SAMPLE_MS, Math.max(0, deadline - performance.now())));
  }
}

async function main() {
  const { values, positionals } = parseArgs({ options: { 'warm-apps': { type: 'boolean' } }, allowPositionals: true });
  const [panelURL, profile] = positionals;
  if (positionals.length !== 2) {
    throw new Error('Usage: node initialize-home.mjs PANEL_URL NEW_CHROME_PROFILE [--warm-apps]');
  }
  const url = new URL(panelURL);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Expected an HTTP(S) panel URL');
  url.searchParams.set('diagnostics', 'quiet');
  url.searchParams.set('setup', '1');
  const warm = values['warm-apps'] || url.searchParams.get('warmSetup') === '1';
  if (warm) {
    url.searchParams.set('suspend', '1');
    url.searchParams.set('adaptiveClock', '1');
  }
  const bootMs = Number(process.env.UNIOS_BOOT_MINUTES ?? 15) * 60_000;
  if (!Number.isSafeInteger(bootMs) || bootMs <= 0 || bootMs > 2_147_483_647) {
    throw new Error('Expected a positive boot deadline in minutes (UNIOS_BOOT_MINUTES)');
  }
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  await mkdir(profile, { mode: 0o700 });
  const browser = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM || undefined,
    headless: true,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
  });
  try {
    const page = browser.pages()[0] ?? await browser.newPage();
    await waitForHome(page, url, bootMs);
    if (warm) {
      console.log('iOS Home verified. Warming Settings and General.');
      await page.evaluate(async scale => (await import('/boot.mjs')).prepareWarmSession(scale),
        Number(url.searchParams.get('panelScale') ?? 3));
      await page.getByRole('button', { name: 'Resume', exact: true }).waitFor({ timeout: FINISH_MS });
    } else {
      console.log('iOS Home verified. Saving initialized disk.');
      const saved = await bounded(() => page.evaluate(async () => (await import('/boot.mjs')).finishInitialization()),
        FINISH_MS, 'Timed out flushing initialized disk');
      if (saved !== true) throw new Error('Initialized disk flush did not complete');
    }
  } finally {
    await browser.close();
  }
  console.log(warm ? 'Warm Home checkpoint saved and browser closed.' : 'Initialized disk saved and browser closed.');
}

try {
  await main();
} catch (error) {
  console.error(`iOS initialization failed: ${error.message}`);
  process.exitCode = 1;
}
