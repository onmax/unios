// SPDX-License-Identifier: GPL-2.0-or-later
// Sets the calling task's kwemu JIT threshold (PR_SET_KW_JIT_THRESHOLD in
// linux-per-task-jit.patch), checks it, and runs a command with it.
//
//   jit-ctl --get                 print the threshold (0 = built-in)
//   jit-ctl --set N [-- CMD ...]  set N (0, 1..0x7fffffff, 0xffffffff or
//                                 "suppress"), check the readback, that a
//                                 forked child and an exec'd program see it,
//                                 then exec CMD
//   jit-ctl --selftest            the above for several values, the return
//                                 form of the GET and the EINVAL cases
//   jit-ctl --expect N            exit 0 if the threshold is N (used by the
//                                 exec check)
//
// Exit status: 2 if the kernel refuses the prctl (a kernel without the
// patch says EINVAL), 3 if a check fails.
#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

#define PR_SET_KW_JIT_THRESHOLD 0x574b4a54
#define PR_GET_KW_JIT_THRESHOLD 0x574b4a55
#define SUPPRESS 0xffffffffu

static int set(uint32_t n)
{
	return prctl(PR_SET_KW_JIT_THRESHOLD, (unsigned long)n, 0UL, 0UL, 0UL);
}

static int get(uint32_t *out)
{
	*out = 0xdeadbeef;
	return prctl(PR_GET_KW_JIT_THRESHOLD, (unsigned long)out, 0UL, 0UL, 0UL);
}

static void fail(const char *what, uint32_t want, uint32_t got)
{
	fprintf(stderr, "jit-ctl: %s: want %" PRIu32 ", got %" PRIu32 "\n", what, want, got);
	exit(3);
}

static uint32_t parse(const char *s)
{
	if (!strcmp(s, "suppress"))
		return SUPPRESS;
	char *end;
	errno = 0;
	unsigned long long v = strtoull(s, &end, 0);
	if (errno || *end || v > 0xffffffffULL) {
		fprintf(stderr, "jit-ctl: bad threshold %s\n", s);
		exit(64);
	}
	return (uint32_t)v;
}

static uint32_t current(void)
{
	uint32_t v;
	if (get(&v)) {
		fprintf(stderr, "jit-ctl: PR_GET_KW_JIT_THRESHOLD: %s\n", strerror(errno));
		exit(2);
	}
	return v;
}

// Set n and check the readback, a forked child, and an exec'd jit-ctl.
static void set_checked(uint32_t n, const char *self)
{
	if (set(n)) {
		fprintf(stderr, "jit-ctl: PR_SET_KW_JIT_THRESHOLD %" PRIu32 ": %s\n", n, strerror(errno));
		exit(2);
	}
	uint32_t v = current();
	if (v != n)
		fail("readback", n, v);
	pid_t pid = fork();
	if (pid == 0)
		_exit(current() == n ? 0 : 1);
	int status = 0;
	if (pid < 0 || waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status))
		fail("fork inheritance (child exit)", 0, (uint32_t)status);
	char arg[16];
	snprintf(arg, sizeof arg, "%" PRIu32, n);
	pid = fork();
	if (pid == 0) {
		execl(self, self, "--expect", arg, (char *)NULL);
		_exit(127);
	}
	if (pid < 0 || waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status))
		fail("exec preservation (child exit)", 0, (uint32_t)status);
	fprintf(stderr, "jit-ctl: threshold %" PRIu32 ": readback, fork and exec ok\n", n);
}

static int selftest(const char *self)
{
	static const uint32_t values[] = { 2048, 1, 0x7fffffff, SUPPRESS, 1048576, 0 };
	for (size_t i = 0; i < sizeof values / sizeof values[0]; i++)
		set_checked(values[i], self);
	// The return form: the value, capped at 0x7fffffff for "suppress".
	set_checked(SUPPRESS, self);
	long r = prctl(PR_GET_KW_JIT_THRESHOLD, 0UL, 0UL, 0UL, 0UL);
	if (r != 0x7fffffff)
		fail("GET return form for suppress", 0x7fffffff, (uint32_t)r);
	set_checked(4096, self);
	r = prctl(PR_GET_KW_JIT_THRESHOLD, 0UL, 0UL, 0UL, 0UL);
	if (r != 4096)
		fail("GET return form", 4096, (uint32_t)r);
	// Out of range, and stray arguments: EINVAL, the value unchanged.
	if (set(0x80000000u) != -1 || errno != EINVAL)
		fail("EINVAL for 0x80000000", EINVAL, (uint32_t)errno);
	if (prctl(PR_SET_KW_JIT_THRESHOLD, 16UL, 1UL, 0UL, 0UL) != -1 || errno != EINVAL)
		fail("EINVAL for arg3", EINVAL, (uint32_t)errno);
	if (current() != 4096)
		fail("value after EINVAL", 4096, current());
	set_checked(0, self);
	puts("jit-ctl selftest ok");
	return 0;
}

int main(int argc, char **argv)
{
	if (argc == 2 && !strcmp(argv[1], "--get")) {
		printf("%" PRIu32 "\n", current());
		return 0;
	}
	if (argc == 3 && !strcmp(argv[1], "--expect"))
		return current() == parse(argv[2]) ? 0 : 1;
	if (argc == 2 && !strcmp(argv[1], "--selftest"))
		return selftest("/proc/self/exe");
	if (argc >= 3 && !strcmp(argv[1], "--set") && (argc == 3 || (!strcmp(argv[3], "--") && argc >= 5))) {
		set_checked(parse(argv[2]), "/proc/self/exe");
		if (argc == 3)
			return 0;
		execvp(argv[4], argv + 4);
		fprintf(stderr, "jit-ctl: exec %s: %s\n", argv[4], strerror(errno));
		return 127;
	}
	fprintf(stderr, "usage: jit-ctl --get | --set N [-- CMD ARGS...] | --selftest | --expect N\n");
	return 64;
}
