/** Opens the published session, taps one icon and records which disk blocks iOS reads, in order. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, output, x, y, seconds = '180'] = process.argv.slice(2);
if (!y) throw new Error('Usage: node experiments/hosted/stream-trace.mjs SITE_URL OUTPUT_JSON X Y [SECONDS]\nX and Y are the icon position as fractions of the screen.');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const profile = await mkdtemp(join(tmpdir(), 'unios-stream-trace-'));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROMIUM || undefined, channel: process.env.CHROMIUM ? undefined : 'chrome', headless: true,
  viewport: { width: 1440, height: 900 },
});
try {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => /^Ready/.test(document.querySelector('#progress').textContent), null, { timeout: 300_000 });
  if (!await page.locator('canvas[data-resumed-session]').count()) throw new Error('The page booted from the disk instead of opening the session.');
  await page.waitForTimeout(2000);
  const box = await page.locator('canvas').boundingBox();
  await page.mouse.click(box.x + box.width * Number(x), box.y + box.height * Number(y), { delay: 80 });
  await page.waitForTimeout(Number(seconds) * 1000);
  await page.locator('canvas').screenshot({ path: output.replace(/(\.json)?$/, '.png') });
  const units = await context.serviceWorkers()[0].evaluate(() => [...globalThis.hostedUnitReads]);
  await writeFile(output, JSON.stringify(units) + '\n');
  console.log(`Recorded ${units.length} blocks: ${output}. Check the picture beside it: the app must be open.`);
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
