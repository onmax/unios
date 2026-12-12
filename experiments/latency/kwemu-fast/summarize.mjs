// SPDX-License-Identifier: GPL-2.0-or-later
// Medians of run-ab.sh's rows per spec and side, as a Markdown table.
//   node summarize.mjs bench.ndjson
import { readFileSync } from 'node:fs';

const rows = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const median = xs => {
  const s = xs.filter(x => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const groups = new Map();
for (const r of rows) {
  const key = `${r.spec}\u0000${r.label}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(r);
}
const fmt = (x, d = 0) => x == null ? '–' : x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
console.log('| Spec | Kernel | n | ok | Guest ms (median) | Trials | Compiled | Compile ms | Freed | Bytes |');
console.log('|---|---|---:|---|---:|---|---:|---:|---:|---:|');
for (const [key, rs] of groups) {
  const [spec, label] = key.split('\u0000');
  const ok = rs.every(r => r.ok ?? (r.exitCode === 0 && !!r.checksum));
  const sums = [...new Set(rs.map(r => r.checksum))].join(',');
  const jit = k => median(rs.map(r => r.jit?.[k]));
  console.log(`| ${spec} | ${label} | ${rs.length} | ${ok ? 'yes' : 'NO'} ${sums.length < 12 ? sums : ''} | **${fmt(median(rs.map(r => r.guestMs)))}** | ${rs.map(r => fmt(r.guestMs)).join(', ')} | ${fmt(jit('compiled'))} | ${fmt(jit('compileMs'), 1)} | ${fmt(jit('freed'))} | ${fmt(jit('bytes'))} |`);
}
