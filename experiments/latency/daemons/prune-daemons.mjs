#!/usr/bin/env node
// Disables noisy, non-essential launchd daemons on a visitor's Data volume through
// launchd's own override file, the one `launchctl disable system/<label>` writes:
//   <Data>/db/com.apple.xpc.launchd/disabled.plist   (/private/var/db/... in the guest)
// Nothing on the System volume changes. A manifest beside the file records what this
// tool set and each label's previous value, so --restore undoes only its own changes.
//
// Usage: prune-daemons.mjs (--dry-run | --apply | --restore) --data DIR [--label LABEL]...
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Each entry: why it is safe to stop and the evidence that it competes for CPU.
export const DEFAULT_LABELS = {
  'com.apple.PerfPowerServices': 'power logging; 735 samples in the first-General profile, 3,484 between 140 and 210 s of first boot',
  'com.apple.bluetoothd': 'no Bluetooth controller in the guest; 188 samples in the first-General profile',
  'com.apple.heard': 'reconnects without pause to a pruned audioaccessoryd (iDroid PR #361 disables it)',
  'com.apple.audiomxd': 'no audio hardware in the browser guest; burned 1.5-1.9 vCPUs on M4 iOS 24B156 during idle and Settings taps',
}

export const OVERRIDES = 'db/com.apple.xpc.launchd/disabled.plist'
export const MANIFEST = `${OVERRIDES}.unios-prune.json`

// ---- property lists: the dictionary of label -> bool launchd keeps -----------------------

function xmlUnescape(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}
function xmlEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function parseXml(text) {
  const body = text.match(/<dict>([\s\S]*)<\/dict>/)
  if (!body) {
    if (/<dict\s*\/>/.test(text)) return {}
    throw new Error('not a dictionary property list')
  }
  const out = {}
  const re = /<key>([\s\S]*?)<\/key>\s*<(true|false)\s*\/>/g
  let m, seen = 0
  while ((m = re.exec(body[1]))) out[xmlUnescape(m[1])] = m[2] === 'true', seen++
  if (seen !== (body[1].match(/<key>/g) || []).length) throw new Error('override values other than booleans')
  return out
}

// bplist00 with one top-level dictionary of string keys and boolean values.
function parseBinary(buf) {
  const t = buf.subarray(buf.length - 32)
  const offSize = t[6], refSize = t[7]
  const count = Number(t.readBigUInt64BE(8)), top = Number(t.readBigUInt64BE(16)), table = Number(t.readBigUInt64BE(24))
  const uint = (at, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + buf[at + i]; return v }
  const offset = i => { if (i >= count) throw new Error('bad object reference'); return uint(table + i * offSize, offSize) }
  const length = (at, low) => {
    if (low !== 15) return [low, at + 1]
    const n = 1 << (buf[at + 1] & 15)
    return [uint(at + 2, n), at + 2 + n]
  }
  const object = i => {
    const at = offset(i), marker = buf[at], kind = marker >> 4, low = marker & 15
    if (marker === 0x08) return false
    if (marker === 0x09) return true
    if (kind === 5 || kind === 6) {
      const [n, start] = length(at, low)
      return kind === 5 ? buf.toString('latin1', start, start + n) : buf.subarray(start, start + 2 * n).swap16().toString('utf16le')
    }
    if (kind === 0xd) {
      const [n, start] = length(at, low)
      const out = {}
      for (let k = 0; k < n; k++) {
        const key = object(uint(start + k * refSize, refSize)), value = object(uint(start + (n + k) * refSize, refSize))
        if (typeof key !== 'string' || typeof value !== 'boolean') throw new Error('override values other than booleans')
        out[key] = value
      }
      return out
    }
    throw new Error(`unsupported binary plist object ${marker.toString(16)}`)
  }
  const root = object(top)
  if (typeof root !== 'object') throw new Error('not a dictionary property list')
  return root
}

export function parsePlist(buf) {
  if (buf.subarray(0, 8).toString('latin1') === 'bplist00') return parseBinary(Buffer.from(buf))
  return parseXml(buf.toString('utf8'))
}

export function writePlist(dict) {
  const rows = Object.keys(dict).sort().map(k => `\t<key>${xmlEscape(k)}</key>\n\t<${dict[k] ? 'true' : 'false'}/>\n`).join('')
  return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0">\n<dict>\n${rows}</dict>\n</plist>\n`
}

// ---- the plan ---------------------------------------------------------------------------

function checkData(data) {
  if (!existsSync(data) || !statSync(data).isDirectory()) throw new Error(`${data}: not a directory`)
  // The System volume (or a whole root filesystem) is never a target.
  for (const p of ['System/Library/CoreServices/SystemVersion.plist', 'usr/libexec', 'System/Library/LaunchDaemons'])
    if (existsSync(join(data, p))) throw new Error(`${data} holds ${p}: give the Data volume (mounted at /private/var), not the system`)
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.tmp`, text)
  renameSync(`${path}.tmp`, path)
}

export function plan({ data, labels }) {
  checkData(data)
  const file = join(data, OVERRIDES)
  const existed = existsSync(file)
  const current = existed ? parsePlist(readFileSync(file)) : {}
  const manifest = readJson(join(data, MANIFEST))
  const changes = labels.filter(l => current[l] !== true).map(l => ({ label: l, from: l in current ? current[l] : null, to: true }))
  return { file, existed, current, manifest, changes }
}

export function apply({ data, labels }) {
  const p = plan({ data, labels })
  if (!p.changes.length) return p
  const manifest = p.manifest || { createdFile: !p.existed, previous: {} }
  for (const c of p.changes) if (!(c.label in manifest.previous)) manifest.previous[c.label] = c.from
  const next = { ...p.current }
  for (const c of p.changes) next[c.label] = true
  writeAtomic(join(data, MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
  writeAtomic(p.file, writePlist(next))
  return p
}

export function restore({ data }) {
  checkData(data)
  const file = join(data, OVERRIDES), manifestPath = join(data, MANIFEST)
  const manifest = readJson(manifestPath)
  if (!manifest) return { restored: [] }
  const current = existsSync(file) ? parsePlist(readFileSync(file)) : {}
  const restored = []
  for (const [label, was] of Object.entries(manifest.previous)) {
    if (was === null) delete current[label]
    else current[label] = was
    restored.push({ label, to: was })
  }
  if (manifest.createdFile && !Object.keys(current).length) rmSync(file, { force: true })
  else writeAtomic(file, writePlist(current))
  rmSync(manifestPath)
  return { restored }
}

// ---- command line -------------------------------------------------------------------------

function main(argv) {
  let mode = null, data = null
  const extra = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run' || a === '--apply' || a === '--restore') {
      if (mode) throw new Error('give one of --dry-run, --apply, --restore')
      mode = a.slice(2)
    } else if (a === '--data') data = argv[++i]
    else if (a === '--label') extra.push(argv[++i])
    else throw new Error(`unknown argument ${a}`)
  }
  if (!mode || !data) throw new Error('usage: prune-daemons.mjs (--dry-run | --apply | --restore) --data DIR [--label LABEL]...')
  if (extra.some(l => !/^[\w.-]+$/.test(l || ''))) throw new Error('a label is a reverse-DNS name')
  const labels = [...Object.keys(DEFAULT_LABELS), ...extra]
  if (mode === 'restore') {
    const r = restore({ data })
    console.log(r.restored.length ? r.restored.map(x => `restore ${x.label} -> ${x.to === null ? '(absent)' : x.to}`).join('\n') : 'nothing to restore')
    return
  }
  const p = mode === 'apply' ? apply({ data, labels }) : plan({ data, labels })
  const verb = mode === 'apply' ? 'disabled' : 'would disable'
  for (const l of labels) {
    const c = p.changes.find(x => x.label === l)
    console.log(c ? `${verb} ${l} (was ${c.from === null ? 'absent' : c.from}): ${DEFAULT_LABELS[l] || 'requested'}` : `already disabled ${l}`)
  }
  console.log(`${mode === 'apply' ? 'wrote' : 'would write'} ${p.file}`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`prune-daemons: ${e.message}`)
    process.exit(2)
  }
}
