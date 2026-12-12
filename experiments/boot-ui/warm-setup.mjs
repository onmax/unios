import { sampleFrame } from './home-frame.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeoutMs = 120_000;

export function disableAsyncCa(options) {
  return (options.get('disableAsyncCa') ?? options.get('warmSetup')) === '1';
}

function difference(left, right) {
  let changed = 0;
  for (let i = 0; i < left.length; i++) changed += left[i] !== right[i];
  return changed / left.length;
}

export function iconServicesTicks(stdout) {
  let total = null;
  const re = /^TASK iconservicesagent \d+\r?\nstate \S+ user_ticks (\d+) sys_ticks (\d+)/gm;
  for (const m of (stdout || '').matchAll(re)) {
    total = (total ?? 0) + Number(m[1]) + Number(m[2]);
  }
  return total;
}

// Wait for iconservicesagent's post-boot icon cache pass to go idle before
// checkpointing so resumed sessions do not compete with it during taps.
export async function waitForIconServicesQuiet(inspectBoot, { pollMs = 2000, quietPolls = 2, maxWaitMs = 90_000 } = {}) {
  const first = iconServicesTicks((await inspectBoot()).stdout);
  if (first === null) return;
  let previous = first;
  let quiet = 0;
  const deadline = performance.now() + maxWaitMs;
  while (performance.now() < deadline) {
    await sleep(pollMs);
    const current = iconServicesTicks((await inspectBoot()).stdout);
    if (current === null) return;
    if (current === previous) {
      if (++quiet >= quietPolls) return;
    } else {
      quiet = 0;
      previous = current;
    }
  }
}

export async function warmSettings({ scale, tap, goHome, inspectBoot }) {
  const canvas = document.querySelector('canvas');
  const width = 96, height = 112;
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });

  // Compare the pinned light-mode layout below the status bar and above the home indicator.
  function fingerprint() {
    const { width: w, height: h } = canvas;
    if (canvas.dataset.power !== 'on' || w !== 390 * scale || h !== 844 * scale) return;
    context.drawImage(canvas, 0, h * .12, w, h * .58, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    const ink = new Uint8Array(width * height);
    let dark = 0, light = 0;
    for (let i = 0; i < ink.length; i++) {
      const px = i * 4;
      ink[i] = Math.max(data[px], data[px + 1], data[px + 2]) < 148;
      dark += ink[i];
      light += Math.min(data[px], data[px + 1], data[px + 2]) > 220;
    }
    if (dark > ink.length * .01 && light > ink.length * .55) return ink;
  }

  async function stableScreen(name, matches) {
    let previous, settledAt;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const ink = fingerprint();
      const now = performance.now();
      if (ink && matches(ink)) {
        if (!previous || difference(previous, ink) > .005) settledAt = now;
        if (now - settledAt >= 500) return ink;
        previous = ink;
      } else {
        previous = undefined;
      }
      await sleep(100);
    }
    throw new Error(name + ' did not settle during warm setup');
  }

  const preferences = async () => /^TASK Preferences (\d+)\r?\nstate [^ZX ] /m.exec((await inspectBoot()).stdout)?.[1];
  if (!sampleFrame(scale).home) throw new Error('Warm setup requires the default Home layout');
  await tap(.616, .695);
  const settings = await stableScreen('Settings', () => !sampleFrame(scale).home);
  const pid = await preferences();
  if (!pid) throw new Error('Settings did not start during warm setup');

  await tap(.45, .67);
  await stableScreen('General', ink => difference(settings, ink) > .03);
  await tap(.09, .084);
  await stableScreen('Back to Settings', ink => difference(settings, ink) < .02);

  await goHome();
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (sampleFrame(scale).home) {
      await sleep(500);
      if (sampleFrame(scale).home) {
        if (await preferences() !== pid) throw new Error('Settings did not stay resident after returning Home');
        await waitForIconServicesQuiet(inspectBoot);
        return;
      }
    }
    await sleep(100);
  }
  throw new Error('Home did not settle during warm setup');
}
