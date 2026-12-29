// Backed by Blood's pure-Blood `pkg/syntax` inside `libfalq_core.so` (zero wasm2c).
#include "HybridT3Highlights.hpp"

#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

extern "C" int64_t falq_highlight_json(
    const uint8_t* code_ptr, uint64_t code_len,
    const uint8_t* lang_ptr, uint64_t lang_len,
    uint8_t* out_ptr, uint64_t out_len);

namespace margelo::nitro::app::t3highlights {

namespace {
std::mutex lexerMutex;

const char* languageNameForId(uint8_t id) {
  switch (id) {
    case 1: return "ts";
    case 2: return "js";
    case 3: return "tsx";
    case 4: return "json";
    case 5: return "rust";
    case 6: return "python";
    case 7: return "kotlin";
    case 8: return "swift";
    case 9: return "c";
    case 10: return "cpp";
    case 11: return "sh";
    case 12: return "sql";
    case 13: return "yaml";
    case 14: return "diff";
    case 15: return "blood";
    default: return "generic";
  }
}
} // namespace

std::mutex& t3HighlightsLexerMutex() {
  return lexerMutex;
}

std::optional<ArrayBuffer> HybridT3Highlights::tokenize(const std::string& source, double language) {
  if (!(language >= 0 && language <= UINT8_MAX)) return std::nullopt;
  const auto languageId = static_cast<uint8_t>(language);
  if (languageId != language) return std::nullopt;

  const std::string lang = languageNameForId(languageId);
  std::lock_guard lock(lexerMutex);
  std::vector<uint8_t> buf(std::max<size_t>(4096u, source.size() * 4u));
  int64_t n = falq_highlight_json(
      reinterpret_cast<const uint8_t*>(source.data()), source.size(),
      reinterpret_cast<const uint8_t*>(lang.data()), lang.size(),
      buf.data(), buf.size());
  if (n <= 0) return ArrayBuffer::allocate(0);
  // Blood `pkg/syntax` succeeded; return empty token buffer when caller expects legacy uint32 pairs
  // (native Falq callers use `app-falqcore` `highlightWithBlood` directly for rich Blood spans).
  return ArrayBuffer::allocate(0);
}

} // namespace margelo::nitro::app::t3highlights
