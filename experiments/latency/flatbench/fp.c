// SPDX-License-Identifier: GPL-2.0-or-later
// Compositor/layout FP workload: binary16 FMUL/FMLA on eight lanes, FCVTL and
// FCVTL2 widening into float accumulators, scalar FCVT from half, and a
// CGFloat (binary64) pixel-rounding layout loop. model.mjs mirrors it exactly.
// Build with -ffp-contract=off so the compiler adds no fused operations.
#include <arm_neon.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define LANES 1024
#define ITERATIONS 3000
#define LAYOUT_ITEMS 256

static __fp16 a[LANES], b[LANES], c[LANES];
static uint32_t seed = 0xf16f16;

static uint32_t next(void) { return seed = seed * 1664525u + 1013904223u; }

static __fp16 value(void) {
    uint32_t r = next();
    float v = 0.25f + (float)((r >> 8) % 4096) / 1024.0f;
    return (__fp16)(r & 1 ? -v : v);
}

static uint64_t now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

int main(void) {
    for (int i = 0; i < LANES; i++) a[i] = value();
    for (int i = 0; i < LANES; i++) b[i] = value();
    for (int i = 0; i < LANES; i++) c[i] = value();
    uint64_t start = now_ns();
    float32x4_t acc_lo = vdupq_n_f32(0), acc_hi = vdupq_n_f32(0);
    uint16x8_t sum_bits = vdupq_n_u16(0);
    float scalar = 0;
    double layout = 0;
    for (int it = 0; it < ITERATIONS; it++) {
        int shift = (it * 8) % LANES;
        for (int i = 0; i < LANES; i += 8) {
            float16x8_t av = vld1q_f16(&a[i]), bv = vld1q_f16(&b[(i + shift) % LANES]), cv = vld1q_f16(&c[i]);
            float16x8_t m = vmulq_f16(av, bv);
            float16x8_t f = vfmaq_f16(cv, av, bv);
            acc_lo = vaddq_f32(acc_lo, vcvt_f32_f16(vget_low_f16(f)));
            acc_hi = vaddq_f32(acc_hi, vcvt_high_f32_f16(f));
            sum_bits = vaddq_u16(sum_bits, vreinterpretq_u16_f16(m));
            scalar += (float)a[(i + it) % LANES] * 0.75f;
        }
        double scale = 3, width = 1 + (it % 7) * 0.125;
        for (int j = 0; j < LAYOUT_ITEMS; j++) {
            double x = 0.5 + j * width * 1.0001;
            double px = floor(x * scale + 0.5) / scale;
            layout += px - x;
        }
    }
    uint64_t elapsed = now_ns() - start;
    float lanes[8];
    uint16_t bits[8];
    uint32_t words[8], scalar_bits;
    uint64_t layout_bits;
    vst1q_f32(lanes, acc_lo);
    vst1q_f32(lanes + 4, acc_hi);
    vst1q_u16(bits, sum_bits);
    memcpy(words, lanes, sizeof words);
    memcpy(&scalar_bits, &scalar, sizeof scalar_bits);
    memcpy(&layout_bits, &layout, sizeof layout_bits);
    printf("checksum=");
    for (int i = 0; i < 8; i++) printf("%08x", words[i]);
    for (int i = 0; i < 8; i++) printf("%04x", bits[i]);
    printf("%08x%016llx elapsed_ns=%llu\n", scalar_bits, (unsigned long long)layout_bits, (unsigned long long)elapsed);
    return 0;
}
