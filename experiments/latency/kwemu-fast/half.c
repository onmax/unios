// SPDX-License-Identifier: GPL-2.0-or-later
// Binary16 compositor shapes that kwemu-fast.patch moves off opexec.jitFp:
// FCVTN/FCVTN2 (4S to 4H/8H), scalar FCVT Hd, Sn, and FADD/FSUB/FMUL on 8H
// lanes, over a 64x64 RGBA "surface" blended for ROUNDS passes. Prints a
// checksum of every half produced, FPSR's cumulative flags and the
// elapsed CLOCK_MONOTONIC time.
//   zig cc -target aarch64-linux-musl -mcpu=generic+fullfp16 -static -O2 -Wall -Wextra -Werror half.c -o half
#include <arm_neon.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define N (64 * 64 * 4)
#define ROUNDS 400

static float src[N];
static float16_t dst[N];

static uint32_t mix(uint32_t h, uint32_t v) { return (h ^ v) * 0x01000193u; }

int main(void) {
	uint32_t seed = 12345;
	for (int i = 0; i < N; i++) {
		seed = seed * 1103515245u + 12345u;
		src[i] = (float)(seed >> 8) / 16777216.0f; // [0, 1)
	}
	struct timespec a, b;
	uint32_t h = 2166136261u;
	clock_gettime(CLOCK_MONOTONIC, &a);
	float16x8_t alpha = vdupq_n_f16((float16_t)0.75f);
	float16x8_t inv = vdupq_n_f16((float16_t)0.25f);
	for (int r = 0; r < ROUNDS; r++) {
		float bias = (float)r / (float)ROUNDS;
		float32x4_t vb = vdupq_n_f32(bias);
		for (int i = 0; i < N; i += 8) {
			float32x4_t lo = vaddq_f32(vld1q_f32(src + i), vb);
			float32x4_t hi = vaddq_f32(vld1q_f32(src + i + 4), vb);
			float16x8_t s = vcombine_f16(vcvt_f16_f32(lo), vcvt_f16_f32(hi)); // fcvtn, fcvtn2
			float16x8_t d = vld1q_f16((const __fp16 *)dst + i);
			float16x8_t o = vaddq_f16(vmulq_f16(s, alpha), vmulq_f16(d, inv)); // fmul, fmul, fadd
			o = vsubq_f16(o, vmulq_f16(o, vdupq_n_f16((float16_t)0.0625f))); // fmul, fsub
			vst1q_f16((__fp16 *)dst + i, o);
		}
		for (int i = 0; i < N; i += 64) {
			volatile float f = src[i] * 3.0f + bias;
			float16_t x = (float16_t)f; // fcvt hD, sN
			uint16_t bits;
			memcpy(&bits, &x, 2);
			h = mix(h, bits);
		}
	}
	clock_gettime(CLOCK_MONOTONIC, &b);
	for (int i = 0; i < N; i++) {
		uint16_t bits;
		memcpy(&bits, &dst[i], 2);
		h = mix(h, bits);
	}
	uint64_t fpsr;
	__asm__ volatile("mrs %0, fpsr" : "=r"(fpsr));
	long long ns = (long long)(b.tv_sec - a.tv_sec) * 1000000000LL + (b.tv_nsec - a.tv_nsec);
	printf("checksum=%08x fpsr=%llx elapsed_ns=%lld\n", h, (unsigned long long)fpsr, ns);
	return 0;
}
