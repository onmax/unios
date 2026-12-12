import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measureTap, passesGate, summarizeTaps } from './tapbench.mjs';

const down = { type: 'pointerdown', device: 'touch', trusted: true, at: 100 };
const up = { ...down, type: 'pointerup', at: 220 };
const transition = { screen: 'other', at: 500 };
const bounced = { screen: 'settings', at: 600 };
const dest = { screen: 'settings', at: 900 };
const history = {
  input: [down, up], frames: [transition, bounced, { screen: 'general', at: 700 }, dest],
  last: dest, power: 'on', confirmedAt: 1150,
};
const expected = {
  pointerdown: { firstResponseMs: 400, destinationMs: 800 },
  pointerup: { firstResponseMs: 280, destinationMs: 680 },
};
assert.deepEqual(measureTap(history, 'general', 'settings'), expected);
const unsettled = measureTap({ ...history, confirmedAt: 1149 }, 'general', 'settings');
assert.deepEqual(unsettled.pointerdown, { firstResponseMs: 400, destinationMs: null });
assert.equal(summarizeTaps([unsettled]).misses, 1);
assert.equal(measureTap({ ...history, input: [down, { ...up, trusted: false }] }, 'general', 'settings'), null);
assert.equal(measureTap({ ...history, power: 'off' }, 'general', 'settings').pointerdown.destinationMs, null);

const timings = (limit, count = 20) => Array.from({ length: count }, (_, i) => {
  const ms = i === count - 1 ? limit : (count - 1 - i) * 100;
  const metric = { firstResponseMs: ms - 50, destinationMs: ms };
  return { pointerdown: metric, pointerup: metric };
});
const passing = summarizeTaps(timings(3000));
assert.deepEqual(passing.pointerdown.destinationMs, { median: 1050, p90: 1800, max: 3000 });
assert.equal(passing.misses, 0);
assert.equal(passesGate(passing, 3000), true);
assert.equal(passesGate(summarizeTaps(timings(3000.01)), 3000), false);
assert.equal(passesGate(summarizeTaps([...timings(3000, 19), null]), 3000), false);
assert.equal(passesGate(summarizeTaps([]), 3000), false);

const trace = fileURLToPath(new URL('./tap-trace/summarize.py', import.meta.url));
const archive = fileURLToPath(new URL('../../evidence/hosted/tap-trace', import.meta.url));
const rows = execFileSync('python3', [trace, archive], { encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line));
assert.equal(rows.length, 6);
assert.equal(rows[0].snapshot_to_destination_ms, null);
assert.deepEqual(rows[1].snapshot_to_first_commit_ms, 2225.515);
assert.deepEqual(rows[1].first_commit_to_first_change_ms, [636.46, 637.825]);
assert.deepEqual(rows[1].first_change_to_destination_ms, 308.95);
assert.deepEqual(rows[1].snapshot_to_destination_ms, [3170.925, 3172.29]);
for (const row of rows.slice(1)) {
  assert.ok(row.snapshot_to_first_commit_ms > 0);
  for (const [i, total] of row.snapshot_to_destination_ms.entries()) {
    assert.ok(Math.abs(total - row.snapshot_to_first_commit_ms -
      row.first_commit_to_first_change_ms[i] - row.first_change_to_destination_ms) <= .002);
  }
}
console.log('Tapbench median/p90/max, 3000 ms/zero-miss gate, and all 6 archived trace tails passed.');
