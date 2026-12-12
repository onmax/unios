// node --test experiments/latency/daemons/prune-daemons.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LABELS, MANIFEST, OVERRIDES, apply, parsePlist, plan, restore, writePlist } from './prune-daemons.mjs'

const cli = join(dirname(fileURLToPath(import.meta.url)), 'prune-daemons.mjs')
const labels = Object.keys(DEFAULT_LABELS)
// plistlib: {'com.apple.heard': False, 'com.example.keep': True, 'com.apple.ünicode': True}
const BINARY = 'YnBsaXN0MDDTAQIDBAUFXxAPY29tLmFwcGxlLmhlYXJkbxARAGMAbwBtAC4AYQBwAHAAbABlAC4A/ABuAGkAYwBvAGQAZV8QEGNvbS5leGFtcGxlLmtlZXAICQgPIUZZWgAAAAAAAAEBAAAAAAAAAAYAAAAAAAAAAAAAAAAAAABb'

function data() {
  const d = mkdtempSync(join(tmpdir(), 'prune-data-'))
  mkdirSync(join(d, 'mobile'))
  return d
}
const overrides = d => parsePlist(readFileSync(join(d, OVERRIDES)))

test('the default list holds the evidence-backed daemons and no essential one', () => {
  assert.deepEqual(labels.sort(), ['com.apple.PerfPowerServices', 'com.apple.audiomxd', 'com.apple.bluetoothd', 'com.apple.heard'])
  for (const essential of ['com.apple.backboardd', 'com.apple.SpringBoard', 'com.apple.runningboardd', 'com.apple.iconservices'])
    assert.ok(!labels.some(l => l.startsWith(essential)))
})

test('--dry-run writes nothing', () => {
  const d = data()
  const out = execFileSync('node', [cli, '--dry-run', '--data', d], { encoding: 'utf8' })
  assert.match(out, /would disable com\.apple\.PerfPowerServices \(was absent\)/)
  assert.ok(!existsSync(join(d, OVERRIDES)) && !existsSync(join(d, MANIFEST)))
})

test('--apply then --restore on a Data volume without overrides leaves it as it was', () => {
  const d = data()
  execFileSync('node', [cli, '--apply', '--data', d, '--label', 'com.apple.analyticsd'])
  assert.deepEqual(overrides(d), Object.fromEntries([...labels, 'com.apple.analyticsd'].map(l => [l, true])))
  const again = execFileSync('node', [cli, '--apply', '--data', d], { encoding: 'utf8' })
  assert.match(again, /already disabled com\.apple\.heard/)
  execFileSync('node', [cli, '--restore', '--data', d])
  assert.ok(!existsSync(join(d, OVERRIDES)) && !existsSync(join(d, MANIFEST)))
})

test('existing overrides survive, and restore returns each label to its old value', () => {
  const d = data()
  mkdirSync(dirname(join(d, OVERRIDES)), { recursive: true })
  writeFileSync(join(d, OVERRIDES), writePlist({ 'com.example.keep': true, 'com.apple.bluetoothd': false }))
  apply({ data: d, labels })
  assert.equal(overrides(d)['com.example.keep'], true)
  assert.equal(overrides(d)['com.apple.bluetoothd'], true)
  // Someone disables another job in between: restore keeps it.
  writeFileSync(join(d, OVERRIDES), writePlist({ ...overrides(d), 'com.example.later': true }))
  restore({ data: d })
  assert.deepEqual(overrides(d), { 'com.example.keep': true, 'com.apple.bluetoothd': false, 'com.example.later': true })
})

test('a binary override file is read and its entries kept', () => {
  const d = data()
  mkdirSync(dirname(join(d, OVERRIDES)), { recursive: true })
  writeFileSync(join(d, OVERRIDES), Buffer.from(BINARY, 'base64'))
  assert.deepEqual(plan({ data: d, labels }).current, { 'com.apple.heard': false, 'com.example.keep': true, 'com.apple.ünicode': true })
  apply({ data: d, labels })
  assert.equal(overrides(d)['com.apple.ünicode'], true)
  restore({ data: d })
  assert.deepEqual(overrides(d), { 'com.apple.heard': false, 'com.example.keep': true, 'com.apple.ünicode': true })
})

test('a System volume or root filesystem is refused', () => {
  const d = data()
  mkdirSync(join(d, 'System/Library/LaunchDaemons'), { recursive: true })
  const r = spawnSync('node', [cli, '--apply', '--data', d], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /give the Data volume/)
  assert.ok(!existsSync(join(d, OVERRIDES)))
})

test('non-boolean override files and bad labels are refused', () => {
  const d = data()
  mkdirSync(dirname(join(d, OVERRIDES)), { recursive: true })
  writeFileSync(join(d, OVERRIDES), '<plist><dict><key>x</key><string>y</string></dict></plist>')
  assert.throws(() => plan({ data: d, labels }), /other than booleans/)
  assert.equal(spawnSync('node', [cli, '--apply', '--data', data(), '--label', '../x']).status, 2)
})
