// Offline check of display-srgb.patch. check-srgb.sh copies srgb_panel_properties,
// its helpers and the Value and Node types out of the patched kernel/iokit.cpp, and
// set_mobilegestalt_variant out of kernel/path.cpp, into srgb-extracted.inc.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#define ILOG(kind, ...) (printf("  log: " __VA_ARGS__), printf("\n"))
namespace {
bool g_panel_srgb = false;
#include "srgb-extracted.inc"

int failures = 0;
void expect(bool ok, const char* what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  failures += !ok;
}

Value data(const std::string& bytes) {
  Value v;
  v.t = Value::kData;
  v.s = bytes;
  return v;
}
Value u32(uint32_t x) { return data(std::string(reinterpret_cast<const char*>(&x), 4)); }

Node node(const char* name) {
  Node n;
  n.name = name;
  n.props.t = Value::kDict;
  n.props.dict = {{"artwork-display-gamut", data(std::string("P3", 3))},
                  {"display-gamut", data("P3")},
                  {"artwork-scale-factor", u32(3)},
                  {"display-bpc", u32(10)},
                  {"bit-depth", u32(12)},
                  {"color-gamut-name", data("sRGB")}};
  return n;
}

const std::string& prop(const Node& n, const char* key) { return n.props.get(key)->s; }
uint32_t prop_u32(const Node& n, const char* key) {
  uint32_t x;
  memcpy(&x, prop(n, key).data(), 4);
  return x;
}
std::string variant(unsigned scale, bool srgb) {
  set_mobilegestalt_variant(scale, srgb);
  return g_gestalt_variant;
}
}  // namespace

int main() {
  g_panel_srgb = false;
  for (const char* name : {"product", "disp0"}) {
    Node n = node(name), before = node(name);
    srgb_panel_properties(n);
    bool same = n.props.dict.size() == before.props.dict.size();
    for (size_t i = 0; same && i < n.props.dict.size(); ++i) same = n.props.dict[i].second.s == before.props.dict[i].second.s;
    expect(same, (std::string("default: ") + name + " unchanged").c_str());
  }

  g_panel_srgb = true;
  Node product = node("product");
  srgb_panel_properties(product);
  expect(prop(product, "artwork-display-gamut") == std::string("sRGB", 5), "--panel-srgb: product/artwork-display-gamut P3\\0 -> sRGB\\0");
  expect(prop(product, "display-gamut") == "sRGB", "--panel-srgb: product/display-gamut P3 -> sRGB");
  expect(prop_u32(product, "artwork-scale-factor") == 3, "--panel-srgb: product/artwork-scale-factor untouched");
  expect(prop_u32(product, "display-bpc") == 10, "--panel-srgb: product/display-bpc untouched (disp0 only)");

  Node disp0 = node("disp0");
  srgb_panel_properties(disp0);
  expect(prop_u32(disp0, "display-bpc") == 8, "--panel-srgb: disp0/display-bpc 10 -> 8");
  expect(prop_u32(disp0, "bit-depth") == 12, "--panel-srgb: disp0/bit-depth 12 untouched (only 10 -> 8)");
  expect(prop(disp0, "color-gamut-name") == "sRGB", "--panel-srgb: values other than P3 untouched");

  Node chosen = node("chosen");
  srgb_panel_properties(chosen);
  expect(prop(chosen, "display-gamut") == "P3", "--panel-srgb: other nodes untouched");

  expect(variant(2, false) == "/com.apple.MobileGestalt.scale2.plist", "gestalt cache: --panel-scale 2 name as before");
  expect(variant(1, false) == "/com.apple.MobileGestalt.scale1.plist", "gestalt cache: --panel-scale 1 name as before");
  expect(variant(3, true) == "/com.apple.MobileGestalt.srgb.plist", "gestalt cache: --panel-srgb");
  expect(variant(2, true) == "/com.apple.MobileGestalt.scale2.srgb.plist", "gestalt cache: --panel-scale 2 --panel-srgb");

  printf("%s (%d failure%s)\n", failures ? "FAILED" : "ALL PASS", failures, failures == 1 ? "" : "s");
  return failures ? 1 : 0;
}
