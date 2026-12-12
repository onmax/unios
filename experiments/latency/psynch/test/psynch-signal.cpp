// Firmware-free harness for iDroid's psynch_cvsignal / psynch_cvwait path.
// Reproduces the SwiftUI MovableLock race where pthread_cond_signal_thread_np
// (B_psynch_cvsignal with a[3] != 0) arrives after a waiter releases its mutex
// and samples U, before the waiter reaches FUTEX_WAIT.
#include <linux/futex.h>
#include <sched.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <climits>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <mutex>
#include <thread>

namespace d {
constexpr int EFAULT_ = 14;
constexpr int EINTR_ = 4;
constexpr int ETIMEDOUT_ = 60;
}

struct Sys {
  uint64_t val = 0;
  int err = 0;
  static Sys ok(uint64_t v = 0) { return {v, 0}; }
  static Sys fail(int e) { return {0, e}; }
};

static uintptr_t g_guest_lo = 0;
static uintptr_t g_guest_hi = 0;

namespace vm {
bool range_in_guest(uint64_t a, uint64_t len) {
  return a >= g_guest_lo && a + len >= a && a + len <= g_guest_hi;
}
}

static bool g_cas_fault = false;

extern "C" int idroid_guest_cas32(uint32_t* addr, uint32_t* expected, uint32_t desired) {
  if (g_cas_fault) return -1;
  uint32_t cur = *expected;
  if (__atomic_compare_exchange_n(addr, &cur, desired, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) {
    return 1;
  }
  *expected = cur;
  return 0;
}

static Sys psynch_mutexdrop(uint64_t) { return Sys::ok(0); }

#include "psynch-extracted.inc"

static Sys dispatch_cvsignal(const uint64_t* a) {
#ifdef HAVE_PSYNCH_CVSIGNAL
  return psynch_cvsignal(a);
#else
  return psynch_cvwake(a[0], a[3] != 0);
#endif
}

struct alignas(8) GuestCond {
  uint8_t raw[48];
};

static uint32_t* cond_u(GuestCond& c, bool misalign) {
  return reinterpret_cast<uint32_t*>(c.raw + (misalign ? 24 : 32));
}

static void init_cond(GuestCond& c, bool misalign, uint32_t u_init) {
  std::memset(c.raw, 0, sizeof(c.raw));
  uint32_t bits = misalign ? (1u << 29) : 0u;
  std::memcpy(c.raw + 12, &bits, sizeof(bits));
  *cond_u(c, misalign) = u_init;
}

// Case 1: deterministic pre-park race.
// Waiter has sampled U=0x100 and released the mutex, but has not entered FUTEX_WAIT yet.
// Signaller sends a directed signal (a[3] = target thread port) with L=0x200 without
// advancing U in userspace (matching Apple libpthread's pthread_cond_signal_thread_np).
// Waiter then calls psynch_cvwait(seen=0x100, timeout=50ms).
// Stock iDroid leaves U=0x100, so FUTEX_WAIT sleeps for 50ms and returns ETIMEDOUT.
// Patched iDroid advances U to 0x200 before waking, so FUTEX_WAIT returns immediately (EINTR).
static int test_pre_park_race(bool misalign, int rounds) {
  GuestCond cv;
  g_guest_lo = reinterpret_cast<uintptr_t>(&cv);
  g_guest_hi = g_guest_lo + sizeof(cv);

  int timeouts = 0;
  for (int i = 0; i < rounds; ++i) {
    uint32_t base = static_cast<uint32_t>(i + 1) << 8;
    uint32_t limit = base + 0x100u;
    init_cond(cv, misalign, base);

    uint64_t sig_args[8] = {
      reinterpret_cast<uint64_t>(&cv),
      limit | 0x1u,  // cvlsgen (flags in low 8 bits)
      base,          // cvugen (unchanged by directed signal in libpthread)
      0x1234,        // target thread port != 0
      0, 0, 0, 0
    };
    Sys sr = dispatch_cvsignal(sig_args);
    if (sr.err != 0) {
      std::printf("pre-park(misalign=%d): signal failed err=%d\n", misalign ? 1 : 0, sr.err);
      return 1;
    }

    uint64_t wait_args[8] = {
      reinterpret_cast<uint64_t>(&cv),
      limit,
      base,          // waiter sampled U before signal
      0, 0, 0,
      0, 50'000'000  // 50 ms timeout
    };
    Sys wr = psynch_cvwait(wait_args);
    if (wr.err == d::ETIMEDOUT_) {
      ++timeouts;
      if (timeouts == 1) {
        std::printf("pre-park(misalign=%d): round %d TIMED OUT (lost directed signal; U=%#x expected>=%#x)\n",
                    misalign ? 1 : 0, i, *cond_u(cv, misalign), limit);
      }
      if (timeouts >= 3) break;
    } else if (wr.err != d::EINTR_) {
      std::printf("pre-park(misalign=%d): unexpected wait err=%d\n", misalign ? 1 : 0, wr.err);
      return 1;
    }
  }
  std::printf("pre-park(misalign=%d): %d/%d timeouts\n", misalign ? 1 : 0, timeouts, rounds);
  return timeouts == 0 ? 0 : 1;
}

// Case 2: concurrent two-thread ping-pong modeled on SwiftUI MovableLock.
static int test_concurrent_handoff(int rounds) {
  GuestCond cv;
  init_cond(cv, false, 0);
  g_guest_lo = reinterpret_cast<uintptr_t>(&cv);
  g_guest_hi = g_guest_lo + sizeof(cv);

  std::mutex mu;
  uint32_t l_seq = 0;
  int turn = 0;
  std::atomic<int> failures{0};

  auto worker = [&](int side) {
    for (int i = 0; i < rounds && failures.load() == 0; ++i) {
      std::unique_lock<std::mutex> lk(mu);
      while (turn != side && failures.load() == 0) {
        uint32_t seen = __atomic_load_n(cond_u(cv, false), __ATOMIC_ACQUIRE);
        uint32_t l_cur = l_seq;
        lk.unlock();
        uint64_t wait_args[8] = {
          reinterpret_cast<uint64_t>(&cv), l_cur, seen, 0, 0, 0, 0, 100'000'000
        };
        Sys wr = psynch_cvwait(wait_args);
        if (wr.err == d::ETIMEDOUT_) {
          failures.fetch_add(1);
          std::printf("concurrent: side %d round %d TIMED OUT\n", side, i);
          return;
        }
        lk.lock();
      }
      if (failures.load() != 0) return;
      turn = 1 - side;
      l_seq += 0x100u;
      uint32_t l_cur = l_seq;
      uint32_t u_cur = __atomic_load_n(cond_u(cv, false), __ATOMIC_ACQUIRE);
      lk.unlock();
      uint64_t sig_args[8] = {
        reinterpret_cast<uint64_t>(&cv), l_cur, u_cur, 0x1000u + static_cast<uint64_t>(1 - side), 0, 0, 0, 0
      };
      dispatch_cvsignal(sig_args);
    }
  };

  std::thread t1(worker, 1);
  worker(0);
  t1.join();
  std::printf("concurrent(%d rounds): %d timeouts\n", rounds, failures.load());
  return failures.load() == 0 ? 0 : 1;
}

// Case 3: fault containment on invalid guest pointer or CAS fault (patched only).
static int test_fault_containment() {
#ifndef HAVE_PSYNCH_CVSIGNAL
  std::printf("fault-containment: skipped on stock\n");
  return 0;
#else
  GuestCond cv;
  init_cond(cv, false, 0x100);
  g_guest_lo = reinterpret_cast<uintptr_t>(&cv);
  g_guest_hi = g_guest_lo + sizeof(cv);

  // Out-of-guest address must return EFAULT without crashing.
  uint64_t bad_args[8] = {0x1000, 0x200, 0x100, 0x1234, 0, 0, 0, 0};
  Sys r1 = dispatch_cvsignal(bad_args);
  if (r1.err != d::EFAULT_) {
    std::printf("fault-containment: bad addr returned err=%d want EFAULT(%d)\n", r1.err, d::EFAULT_);
    return 1;
  }

  // Repeated CAS fault (unmapped/RO page) must return EFAULT after retries.
  g_cas_fault = true;
  uint64_t fault_args[8] = {reinterpret_cast<uint64_t>(&cv), 0x200, 0x100, 0x1234, 0, 0, 0, 0};
  Sys r2 = dispatch_cvsignal(fault_args);
  g_cas_fault = false;
  if (r2.err != d::EFAULT_) {
    std::printf("fault-containment: cas fault returned err=%d want EFAULT(%d)\n", r2.err, d::EFAULT_);
    return 1;
  }

  std::printf("fault-containment: PASS\n");
  return 0;
#endif
}

int main(int argc, char** argv) {
  int rounds = argc > 1 ? std::atoi(argv[1]) : 50;
  int conc = argc > 2 ? std::atoi(argv[2]) : 500;
  int fail = 0;
  fail |= test_pre_park_race(false, rounds);
  fail |= test_pre_park_race(true, rounds);
  fail |= test_concurrent_handoff(conc);
  fail |= test_fault_containment();
  return fail;
}
