// SPDX-License-Identifier: GPL-2.0-or-later
// One description of the flatbench workloads. gen.mjs writes the guest C from
// it and bench.mjs computes the expected checksums from it in JavaScript.

export const FLAT = { functions: 6144, ops: 72, minReps: 50, maxReps: 400, seed: 0x5eed1234 };
export const FP = { lanes: 1024, iterations: 3000, layoutItems: 256 };

const u32 = x => x >>> 0;
const rotl = (x, r) => u32((x << r) | (x >>> (32 - r)));

function lcg(seed) {
  let s = u32(seed);
  return () => (s = u32(Math.imul(s, 1664525) + 1013904223));
}

// Each function is a fixed sequence of 32-bit operations on x, with y as a
// per-call input so calls cannot be folded. Kinds: 0 add, 1 xor, 2 rotate,
// 3 multiply by an odd constant, 4 xor-shift, 5 add y^C, 6 select on a bit.
export function flatProgram({ functions, ops, minReps, maxReps, seed } = FLAT) {
  const next = lcg(seed);
  const bodies = [];
  for (let f = 0; f < functions; f++) {
    const body = [];
    let last = -1;
    for (let i = 0; i < ops; i++) {
      let kind;
      do kind = next() % 7; while (kind === last && kind !== 2 && kind !== 4);
      last = kind;
      const a = next(), b = next();
      body.push([kind, a, b]);
    }
    bodies.push(body);
  }
  const reps = Array.from({ length: functions }, () => minReps + (next() % (maxReps - minReps + 1)));
  // Call order inside a round: a fixed permutation that scatters calls across the text.
  const order = Array.from({ length: functions }, (_, i) => i);
  for (let i = functions - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { bodies, reps, order, maxReps };
}

export function runBody(body, x, y) {
  for (const [kind, a, b] of body) {
    switch (kind) {
      case 0: x = u32(x + a); break;
      case 1: x = u32(x ^ a); break;
      case 2: x = rotl(x, 1 + (a % 31)); break;
      case 3: x = u32(Math.imul(x, a | 1)); break;
      case 4: x = u32(x ^ (x >>> (1 + (a % 31)))); break;
      case 5: x = u32(x + u32(y ^ a)); break;
      case 6: x = (x & (1 << (a % 32))) ? u32(x ^ b) : u32(x + a); break;
    }
  }
  return x;
}

// The guest's dispatcher: rounds over the permutation; a function runs in
// every round below its repetition count. The hot dispatch stub mixes the
// function index into y (it models objc_msgSend's cache probe).
export function flatChecksum(program = flatProgram()) {
  const { bodies, reps, order, maxReps } = program;
  let x = 0x9e3779b9, calls = 0;
  for (let round = 0; round < maxReps; round++) {
    for (const f of order) {
      if (reps[f] <= round) continue;
      const y = u32(Math.imul(round, 0x85ebca6b) ^ f);
      x = runBody(bodies[f], x, y);
      calls++;
    }
  }
  return { checksum: x, calls };
}

// FP workload reference. Inputs are binary16 values in [0.25, 4.25) with
// random sign, so products and fused sums are exact in binary64 and a single
// Math.f16round gives the correctly rounded half result.
export function fpInputs({ lanes } = FP) {
  const next = lcg(0xf16f16);
  const value = () => {
    const r = next();
    const v = Math.fround(0.25 + ((r >>> 8) % 4096) / 1024);
    return Math.f16round(r & 1 ? -v : v);
  };
  const a = Array.from({ length: lanes }, value);
  const b = Array.from({ length: lanes }, value);
  const c = Array.from({ length: lanes }, value);
  return { a, b, c };
}

export function fpChecksum({ lanes, iterations, layoutItems } = FP) {
  const { a, b, c } = fpInputs({ lanes });
  const half = new Float16Array(1), halfBits = new Uint16Array(half.buffer);
  const bits16 = v => { half[0] = v; return halfBits[0]; };
  const acc = new Float32Array(8);
  const sumBits = new Uint16Array(8);
  let scalar = 0, layout = 0;
  for (let it = 0; it < iterations; it++) {
    const shift = (it * 8) % lanes;
    for (let i = 0; i < lanes; i += 8) {
      for (let l = 0; l < 8; l++) {
        const av = a[i + l], bv = b[(i + shift + l) % lanes], cv = c[i + l];
        const m = Math.f16round(av * bv);
        const f = Math.f16round(cv + av * bv);
        acc[l] = Math.fround(acc[l] + f);
        sumBits[l] = (sumBits[l] + bits16(m)) & 0xffff;
      }
      scalar = Math.fround(scalar + Math.fround(a[(i + it) % lanes] * 0.75));
    }
    const scale = 3, width = 1 + (it % 7) * 0.125;
    for (let j = 0; j < layoutItems; j++) {
      const x = 0.5 + j * width * 1.0001;
      const px = Math.floor(x * scale + 0.5) / scale;
      layout += px - x;
    }
  }
  const f32 = new Float32Array(acc), f32b = new Uint32Array(f32.buffer);
  const sb = new Uint32Array(new Float32Array([scalar]).buffer)[0];
  const lb = new BigUint64Array(new Float64Array([layout]).buffer)[0];
  let words = [...f32b].map(w => w.toString(16).padStart(8, '0')).join('');
  words += [...sumBits].map(w => w.toString(16).padStart(4, '0')).join('');
  words += sb.toString(16).padStart(8, '0') + lb.toString(16).padStart(16, '0');
  return words;
}
