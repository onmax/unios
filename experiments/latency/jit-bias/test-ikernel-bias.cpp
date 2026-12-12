#include "jit_bias.h"

#include <cassert>
#include <cstdio>

int main() {
  using namespace idroid::jit_bias;
  assert(!parse("--root"));
  const auto defaults = parse("--jit-bias");
  assert(defaults && defaults->foreground == 0 && defaults->background == UINT32_MAX);
  const auto custom = parse("--jit-bias=4096:0");
  assert(custom && custom->foreground == 4096 && custom->background == 0);
  const auto max = parse("--jit-bias=0:4294967295");
  assert(max && max->foreground == 0 && max->background == UINT32_MAX);
  for (auto arg : {"--jit-bias=", "--jit-bias=1", "--jit-bias=:1", "--jit-bias=1:",
                   "--jit-bias=-1:2", "--jit-bias=1:+2", "--jit-bias= 1:2",
                   "--jit-bias=4294967296:2", "--jit-bias=1:4294967296",
                   "--jit-bias=1:2:3", "--jit-bias=1:2x"}) {
    assert(!parse(arg));
  }

  for (auto path : {"/usr/libexec/backboardd", "/System/Library/CoreServices/SpringBoard.app/SpringBoard",
                    "/Applications/Preferences.app/Preferences",
                    "/var/containers/Bundle/Application/UUID/Example.app/Example",
                    "/private/var/containers/Bundle/Application/UUID/Example.app/Example"}) {
    assert(threshold_for(path, *defaults) == 0);
    assert(threshold_for(path, *custom) == 4096);
  }
  for (auto path : {"/usr/libexec/PerfPowerServices", "/usr/sbin/bluetoothd", "/usr/libexec/heard",
                    "/System/Library/PrivateFrameworks/ChronoCore.framework/Support/chronod",
                    "/usr/libexec/AssetCache/AssetCache"}) {
    assert(threshold_for(path, *defaults) == UINT32_MAX);
  }
  for (auto path : {"/sbin/launchd", "/usr/libexec/launchd", "/usr/libexec/idroid-installd", "/probe",
                    "/Applications/daemon", "/Applications/Preferences.app",
                    "/other/Applications/Preferences.app/Preferences",
                    "/System/Library/PrivateFrameworks/Foo.framework/Foo.app/Foo"}) {
    assert(threshold_for(path, *defaults) == 0);
  }
  assert(threshold_for("/usr/libexec/backboardd", *custom) == 4096);
  assert(threshold_for("/usr/libexec/heard", *custom) == 0);
  assert(!configured);
  std::puts("ikernel JIT bias parsing and path tiers: PASS");
}
