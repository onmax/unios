// Firmware-free check of iDroid's HID event queue (kernel/iokit.cpp). The hid_* functions
// are taken verbatim from the iokit.cpp under test (extract.py writes hid-extracted.inc);
// this file supplies the client side as Apple's IOKit does it:
//
// - IODataQueueDequeue: read the entry at head, publish the new head, and when that makes
//   the queue empty, a sequentially consistent fence before looking at tail again.
// - IOHIDEventServicePlugin: on each message to the notification port, dequeue while
//   head != tail, then wait for the next message.
//
// The notification port is a counting message queue. A lost wakeup is a moment when the
// client waits longer than kStallMs with events in the queue and no message to wake it.
// The harness then drains the queue itself so the run can finish, and counts the stall.
//
// Exit 0 only if no event is lost, duplicated, reordered or stalled in any scenario.
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

namespace ipc {
uint64_t kernel_send(uint32_t dest_name, uint32_t dest_disposition, const uint8_t* msg, uint32_t size,
                     uint64_t reply_notifier = 0);
}

namespace {
constexpr uint32_t kHidQueueBytes = 0x10000;
constexpr uint32_t kHidQueueSize = kHidQueueBytes - 12 - 28;
struct HidService {
  int node = -1;
  uint32_t usage_page = 0;
  uint32_t* queue = nullptr;
  uint32_t notify_port = 0;
};
std::mutex g_hid_lock;

#include "hid-extracted.inc"

#ifndef HAVE_HID_SET_NOTIFY_PORT
// Stock io_connect_set_notification_port: the name is stored, nothing else.
void hid_set_notify_port(HidService& d, uint32_t port) { d.notify_port = port; }
#endif
#ifndef HAVE_HID_WAKE
// Stock hostlink has no 'IDWK' (an unknown magic closes the panel connection).
bool hid_wake(HidService&) { return false; }
constexpr bool kHasWake = false;
#else
constexpr bool kHasWake = true;
#endif

constexpr uint32_t kPort = 0x1103;
constexpr int kStallMs = 30;

// The client's receive right: messages counted, one taken per wait.
std::mutex g_port_lock;
std::condition_variable g_port_cv;
uint64_t g_messages = 0, g_sent = 0;
}  // namespace

uint64_t ipc::kernel_send(uint32_t dest, uint32_t disp, const uint8_t* msg, uint32_t size, uint64_t) {
  uint32_t hdr[6];
  memcpy(hdr, msg, sizeof hdr);
  if (dest != kPort || disp != 20 || size != 24 || hdr[1] != 24 || hdr[2] != kPort) {
    fprintf(stderr, "bad notification: dest %#x disp %u size %u\n", dest, disp, size);
    abort();
  }
  std::lock_guard<std::mutex> h(g_port_lock);
  ++g_messages;
  ++g_sent;
  g_port_cv.notify_one();
  return 0;
}

namespace {
struct Event {  // what a touch phase carries here: its number and phase, padded to a digitizer event
  uint32_t seq, phase;
  uint8_t pad[192];
};

// IODataQueueDequeue (IOKitUser IODataQueueClient.c), single consumer.
bool client_dequeue(uint32_t* q, Event* out) {
  uint8_t* entries = reinterpret_cast<uint8_t*>(q + 3);
  uint32_t head = __atomic_load_n(&q[1], __ATOMIC_RELAXED);
  uint32_t tail = __atomic_load_n(&q[2], __ATOMIC_ACQUIRE);
  if (head == tail) return false;
  uint32_t size, new_head;
  const uint8_t* data;
  memcpy(&size, entries + head, 4);
  if (head + 4 > kHidQueueSize || head + 4 + size > kHidQueueSize) {
    memcpy(&size, entries, 4);
    data = entries + 4;
    new_head = size + 4;
  } else {
    data = entries + head + 4;
    new_head = head + 4 + size;
  }
  if (size != sizeof(Event)) {
    fprintf(stderr, "corrupt entry: size %u at head %u\n", size, head);
    abort();
  }
  memcpy(out, data, sizeof *out);
  __atomic_store_n(&q[1], new_head, __ATOMIC_RELEASE);
  if (new_head == tail) __atomic_thread_fence(__ATOMIC_SEQ_CST);
  return true;
}

bool data_available(uint32_t* q) {
  return __atomic_load_n(&q[1], __ATOMIC_RELAXED) != __atomic_load_n(&q[2], __ATOMIC_RELAXED);
}

struct Result {
  uint64_t received = 0, lost = 0, out_of_order = 0, stalls = 0;
};

struct Client {
  uint32_t* q;
  std::atomic<bool> done{false};
  uint64_t expect = 0;
  Result r;

  void take(const Event& e) {
    if (e.seq != expect) {
      if (e.seq > expect) r.lost += e.seq - expect;
      else ++r.out_of_order;
    }
    expect = e.seq + 1;
    ++r.received;
  }
  void drain() {
    Event e;
    while (data_available(q))
      if (client_dequeue(q, &e)) take(e);
  }
  void run(uint64_t total) {
    while (r.received < total) {
      std::unique_lock<std::mutex> l(g_port_lock);
      if (!g_port_cv.wait_for(l, std::chrono::milliseconds(kStallMs), [] { return g_messages > 0; })) {
        l.unlock();
        // A producer between publishing the tail and sending holds g_hid_lock: wait it out.
        { std::lock_guard<std::mutex> h(g_hid_lock); }
        {
          std::lock_guard<std::mutex> p(g_port_lock);
          if (g_messages > 0) continue;
        }
        if (data_available(q)) {  // events and no message: the wakeup was lost
          ++r.stalls;
          drain();
        } else if (done && r.received < total && !data_available(q)) {
          break;  // the producer finished and nothing more can come
        }
        continue;
      }
      --g_messages;
      l.unlock();
      drain();
    }
  }
};

void reset(HidService& d, std::vector<uint32_t>& mem) {
  mem.assign(kHidQueueBytes / 4, 0);
  d = HidService{};
  d.queue = mem.data();
  d.queue[0] = kHidQueueSize;
  g_messages = g_sent = 0;
}

// Scenario 1: rapid down/up cycles from the host thread, while another thread sends
// 'IDWK' wakes (when the kernel has them). Back-pressure keeps the queue from filling,
// so a missing event can only be a wakeup or queue bug.
bool rapid_taps(uint64_t cycles, bool wakes) {
  HidService d;
  std::vector<uint32_t> mem;
  reset(d, mem);
  hid_set_notify_port(d, kPort);
  const uint64_t total = cycles * 2;
  Client c;
  c.q = d.queue;
  std::thread client([&] { c.run(total); });
  std::atomic<bool> stop{false};
  std::atomic<uint64_t> wakes_sent{0};
  std::thread waker([&] {
    while (wakes && !stop) {
      {
        std::lock_guard<std::mutex> h(g_hid_lock);
        hid_wake(d);
      }
      ++wakes_sent;
      std::this_thread::sleep_for(std::chrono::microseconds(50));
    }
  });
  Event e{};
  uint64_t produced = 0;
  for (uint64_t i = 0; i < cycles; ++i) {
    for (uint32_t phase : {1u, 3u}) {  // down, up
      while (true) {  // back-pressure at half the queue
        uint32_t h = __atomic_load_n(&d.queue[1], __ATOMIC_ACQUIRE), t = __atomic_load_n(&d.queue[2], __ATOMIC_RELAXED);
        uint32_t used = t >= h ? t - h : kHidQueueSize - h + t;
        if (used < kHidQueueSize / 2) break;
        std::this_thread::yield();
      }
      e.seq = static_cast<uint32_t>(produced++);
      e.phase = phase;
      std::lock_guard<std::mutex> h(g_hid_lock);
      hid_enqueue(d, &e, sizeof e);
    }
  }
  c.done = true;
  client.join();
  stop = true;
  waker.join();
  bool ok = c.r.received == total && !c.r.lost && !c.r.out_of_order && !c.r.stalls;
  printf("rapid-taps%s: %llu down/up cycles, %llu events received, %llu lost, %llu reordered, %llu stalled "
         "wakeups, %llu notifications, %llu IDWK wakes: %s\n",
         wakes ? "+IDWK" : "", (unsigned long long)cycles, (unsigned long long)c.r.received,
         (unsigned long long)c.r.lost, (unsigned long long)c.r.out_of_order, (unsigned long long)c.r.stalls,
         (unsigned long long)g_sent, (unsigned long long)wakes_sent.load(), ok ? "PASS" : "FAIL");
  return ok;
}

// Scenario 2: a touch arrives after the client mapped the queue but before it gave its
// notification port (or while it re-registers one). The client then waits for a message.
bool early_touch() {
  HidService d;
  std::vector<uint32_t> mem;
  reset(d, mem);
  Event e{};
  {
    std::lock_guard<std::mutex> h(g_hid_lock);
    e.seq = 0, e.phase = 1;
    hid_enqueue(d, &e, sizeof e);
    e.seq = 1, e.phase = 3;
    hid_enqueue(d, &e, sizeof e);
    hid_set_notify_port(d, kPort);
  }
  Client c;
  c.q = d.queue;
  c.done = true;
  std::unique_lock<std::mutex> l(g_port_lock);
  bool woke = g_port_cv.wait_for(l, std::chrono::milliseconds(200), [] { return g_messages > 0; });
  l.unlock();
  if (woke) c.drain();
  // Later taps: with the queue already non-empty, stock never notifies again.
  {
    std::lock_guard<std::mutex> h(g_hid_lock);
    e.seq = 2, e.phase = 1;
    hid_enqueue(d, &e, sizeof e);
  }
  l.lock();
  bool woke2 = g_port_cv.wait_for(l, std::chrono::milliseconds(200), [] { return g_messages > 0; });
  l.unlock();
  if (woke2) c.drain();
  bool ok = woke && woke2 && c.r.received == 3 && !c.r.lost;
  printf("early-touch: queued before the port, woken %d, next tap woken %d, %llu of 3 events: %s\n", woke, woke2,
         (unsigned long long)c.r.received, ok ? "PASS" : "FAIL");
  return ok;
}

// Scenario 3: 'IDWK' never adds an event. On an empty queue it sends nothing; on a
// queue with unread events it sends one message and the events are unchanged.
bool wake_is_pure() {
  if (!kHasWake) {
    printf("idwk: this kernel has no IDWK packet: FAIL\n");
    return false;
  }
  HidService d;
  std::vector<uint32_t> mem;
  reset(d, mem);
  hid_set_notify_port(d, kPort);
  bool ok = true;
  {
    std::lock_guard<std::mutex> h(g_hid_lock);
    ok &= !hid_wake(d) && g_sent == 0;
    Event e{};
    e.seq = 0, e.phase = 1;
    hid_enqueue(d, &e, sizeof e);
    uint32_t tail = d.queue[2];
    uint64_t before = g_sent;
    ok &= hid_wake(d) && g_sent == before + 1 && d.queue[2] == tail && d.queue[1] == 0;
  }
  printf("idwk: empty queue sends nothing, unread queue re-signalled without a new entry: %s\n", ok ? "PASS" : "FAIL");
  return ok;
}
}  // namespace

int main(int argc, char** argv) {
  uint64_t cycles = argc > 1 ? strtoull(argv[1], nullptr, 0) : 100;
  int rounds = argc > 2 ? atoi(argv[2]) : 1;
  bool ok = true;
  for (int r = 0; r < rounds; ++r) ok &= rapid_taps(cycles, false);
  ok &= rapid_taps(cycles, true);
  ok &= early_touch();
  ok &= wake_is_pure();
  printf("%s\n", ok ? "ALL PASS" : "FAILED");
  return ok ? 0 : 1;
}
