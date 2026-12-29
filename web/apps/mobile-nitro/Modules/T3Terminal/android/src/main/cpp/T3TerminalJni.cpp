// Blood `pkg/vt`-backed terminal JNI bridge (`libfalq_core.so`) emitting full-color T3VT v1 frames.
#include <jni.h>
#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

extern "C" int64_t falq_vt_render_cells(
    const uint8_t* ptr, uint64_t len,
    uint32_t cols, uint32_t rows,
    uint8_t* out_ptr, uint64_t out_len);

namespace {

constexpr uint32_t kSnapshotMagic = 0x54563354;
constexpr uint16_t kSnapshotVersion = 1;
constexpr size_t kMaxRawBytes = 256u * 1024u;
constexpr int64_t kErrBufferTooSmall = -3;
constexpr size_t kMaxCellsJsonBytes = 8u * 1024u * 1024u;

constexpr uint16_t kVtFlagDim = 1u << 2;
constexpr uint16_t kVtFlagInverse = 1u << 3;
constexpr uint16_t kCanvasFlagMask =
    (1u << 0) | (1u << 1) | (1u << 4) | (1u << 5) | (1u << 6) | (1u << 7);

struct VtBgSpan {
  uint32_t start = 0;
  uint32_t end = 0;
  int64_t bg = -1;
};

struct VtRun {
  uint32_t start = 0;
  uint32_t end = 0;
  std::string text;
  int64_t fg = -1;
  int64_t bg = -1;
  uint16_t flags = 0;
};

struct VtRow {
  std::vector<VtBgSpan> bgs;
  std::vector<VtRun> runs;
};

struct VtFrameData {
  uint32_t cols = 0;
  uint32_t rows = 0;
  uint32_t cx = 0;
  uint32_t cy = 0;
  bool cvis = true;
  uint8_t cstyle = 1;
  bool cblink = false;
  uint64_t sbLen = 0;
  std::vector<std::string> scrollback;
  std::vector<VtRow> lines;
};

struct CellData {
  uint32_t fg = 0xFFE4E4E7;
  uint32_t bg = 0xFF09090B;
  uint16_t flags = 0;
  std::string text;
};

struct Session {
  uint32_t cols = 80;
  uint32_t rows = 24;
  uint32_t fg = 0xFFE4E4E7;
  uint32_t bg = 0xFF09090B;
  uint32_t cursor = 0xFF60A5FA;
  int64_t scrollOffset = 0;
  std::vector<uint8_t> raw;
  std::string lastPlain;
  std::mutex mutex;
};

Session* fromHandle(jlong h) { return reinterpret_cast<Session*>(static_cast<intptr_t>(h)); }

void pushU8(std::vector<uint8_t>& out, uint8_t v) { out.push_back(v); }
void pushU16(std::vector<uint8_t>& out, uint16_t v) {
  pushU8(out, static_cast<uint8_t>(v & 0xFF));
  pushU8(out, static_cast<uint8_t>((v >> 8) & 0xFF));
}
void pushU32(std::vector<uint8_t>& out, uint32_t v) {
  pushU16(out, static_cast<uint16_t>(v & 0xFFFF));
  pushU16(out, static_cast<uint16_t>((v >> 16) & 0xFFFF));
}

jbyteArray toJavaBytes(JNIEnv* env, const std::vector<uint8_t>& bytes) {
  auto arr = env->NewByteArray(static_cast<jsize>(bytes.size()));
  if (arr && !bytes.empty()) {
    env->SetByteArrayRegion(arr, 0, static_cast<jsize>(bytes.size()),
                            reinterpret_cast<const jbyte*>(bytes.data()));
  }
  return arr;
}

void appendUtf8(std::string& out, uint32_t cp) {
  if (cp < 0x80u) {
    out.push_back(static_cast<char>(cp));
  } else if (cp < 0x800u) {
    out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
    out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
  } else if (cp < 0x10000u) {
    out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
    out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
    out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
  } else if (cp <= 0x10FFFFu) {
    out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
    out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
    out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
    out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
  }
}

class JsonReader {
 public:
  JsonReader(const char* data, size_t len) : data_(data), len_(len) {}

  void skipWs() {
    while (pos_ < len_ && (data_[pos_] == ' ' || data_[pos_] == '\t' ||
                           data_[pos_] == '\r' || data_[pos_] == '\n')) {
      ++pos_;
    }
  }

  bool consume(char ch) {
    skipWs();
    if (pos_ < len_ && data_[pos_] == ch) {
      ++pos_;
      return true;
    }
    return false;
  }

  char peek() {
    skipWs();
    return pos_ < len_ ? data_[pos_] : '\0';
  }

  bool readString(std::string& out) {
    out.clear();
    if (!consume('"')) return false;
    while (pos_ < len_) {
      char c = data_[pos_++];
      if (c == '"') return true;
      if (c != '\\') {
        out.push_back(c);
        continue;
      }
      if (pos_ >= len_) return false;
      char esc = data_[pos_++];
      switch (esc) {
        case '"': out.push_back('"'); break;
        case '\\': out.push_back('\\'); break;
        case '/': out.push_back('/'); break;
        case 'b': out.push_back('\b'); break;
        case 'f': out.push_back('\f'); break;
        case 'n': out.push_back('\n'); break;
        case 'r': out.push_back('\r'); break;
        case 't': out.push_back('\t'); break;
        case 'u': {
          uint32_t u1 = 0;
          if (!readHex4(u1)) return false;
          if (u1 >= 0xD800u && u1 <= 0xDBFFu && pos_ + 6 <= len_ &&
              data_[pos_] == '\\' && data_[pos_ + 1] == 'u') {
            pos_ += 2;
            uint32_t u2 = 0;
            if (!readHex4(u2)) return false;
            if (u2 >= 0xDC00u && u2 <= 0xDFFFu) {
              uint32_t cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
              appendUtf8(out, cp);
              break;
            }
          }
          appendUtf8(out, u1);
          break;
        }
        default: out.push_back(esc); break;
      }
    }
    return false;
  }

  bool readInt64(int64_t& out) {
    skipWs();
    if (pos_ >= len_) return false;
    bool neg = false;
    if (data_[pos_] == '-') {
      neg = true;
      ++pos_;
    }
    if (pos_ >= len_ || !std::isdigit(static_cast<unsigned char>(data_[pos_]))) return false;
    uint64_t val = 0;
    while (pos_ < len_ && std::isdigit(static_cast<unsigned char>(data_[pos_]))) {
      val = val * 10u + static_cast<uint64_t>(data_[pos_++] - '0');
    }
    out = neg ? -static_cast<int64_t>(val) : static_cast<int64_t>(val);
    return true;
  }

  bool readBool(bool& out) {
    skipWs();
    if (pos_ + 4 <= len_ && std::string(data_ + pos_, 4) == "true") {
      pos_ += 4;
      out = true;
      return true;
    }
    if (pos_ + 5 <= len_ && std::string(data_ + pos_, 5) == "false") {
      pos_ += 5;
      out = false;
      return true;
    }
    return false;
  }

  bool skipValue() {
    char c = peek();
    if (c == '"') {
      std::string dummy;
      return readString(dummy);
    }
    if (c == '{') {
      ++pos_;
      if (consume('}')) return true;
      while (true) {
        std::string k;
        if (!readString(k) || !consume(':') || !skipValue()) return false;
        if (consume(',')) continue;
        return consume('}');
      }
    }
    if (c == '[') {
      ++pos_;
      if (consume(']')) return true;
      while (true) {
        if (!skipValue()) return false;
        if (consume(',')) continue;
        return consume(']');
      }
    }
    if (c == 't' && pos_ + 4 <= len_) { pos_ += 4; return true; }
    if (c == 'f' && pos_ + 5 <= len_) { pos_ += 5; return true; }
    if (c == 'n' && pos_ + 4 <= len_) { pos_ += 4; return true; }
    if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
      ++pos_;
      while (pos_ < len_) {
        char d = data_[pos_];
        if (std::isdigit(static_cast<unsigned char>(d)) || d == '.' || d == 'e' || d == 'E' || d == '+' || d == '-') {
          ++pos_;
        } else {
          break;
        }
      }
      return true;
    }
    return false;
  }

 private:
  bool readHex4(uint32_t& out) {
    if (pos_ + 4 > len_) return false;
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
      char ch = data_[pos_++];
      v <<= 4;
      if (ch >= '0' && ch <= '9') v |= static_cast<uint32_t>(ch - '0');
      else if (ch >= 'a' && ch <= 'f') v |= static_cast<uint32_t>(10 + ch - 'a');
      else if (ch >= 'A' && ch <= 'F') v |= static_cast<uint32_t>(10 + ch - 'A');
      else return false;
    }
    out = v;
    return true;
  }

  const char* data_;
  size_t len_;
  size_t pos_ = 0;
};

bool parseBgSpan(JsonReader& r, VtBgSpan& span) {
  if (!r.consume('{')) return false;
  if (r.consume('}')) return true;
  while (true) {
    std::string k;
    if (!r.readString(k) || !r.consume(':')) return false;
    int64_t v = 0;
    if (k == "s") { if (!r.readInt64(v)) return false; span.start = static_cast<uint32_t>(std::max<int64_t>(0, v)); }
    else if (k == "e") { if (!r.readInt64(v)) return false; span.end = static_cast<uint32_t>(std::max<int64_t>(0, v)); }
    else if (k == "bg") { if (!r.readInt64(v)) return false; span.bg = v; }
    else if (!r.skipValue()) return false;
    if (r.consume(',')) continue;
    return r.consume('}');
  }
}

bool parseRun(JsonReader& r, VtRun& run) {
  if (!r.consume('{')) return false;
  if (r.consume('}')) return true;
  while (true) {
    std::string k;
    if (!r.readString(k) || !r.consume(':')) return false;
    int64_t v = 0;
    if (k == "s") { if (!r.readInt64(v)) return false; run.start = static_cast<uint32_t>(std::max<int64_t>(0, v)); }
    else if (k == "e") { if (!r.readInt64(v)) return false; run.end = static_cast<uint32_t>(std::max<int64_t>(0, v)); }
    else if (k == "t") { if (!r.readString(run.text)) return false; }
    else if (k == "fg") { if (!r.readInt64(v)) return false; run.fg = v; }
    else if (k == "bg") { if (!r.readInt64(v)) return false; run.bg = v; }
    else if (k == "fl") { if (!r.readInt64(v)) return false; run.flags = static_cast<uint16_t>(v & 0xFFFF); }
    else if (!r.skipValue()) return false;
    if (r.consume(',')) continue;
    return r.consume('}');
  }
}

bool parseRow(JsonReader& r, VtRow& row) {
  if (!r.consume('{')) return false;
  if (r.consume('}')) return true;
  while (true) {
    std::string k;
    if (!r.readString(k) || !r.consume(':')) return false;
    if (k == "bgs") {
      if (!r.consume('[')) return false;
      if (!r.consume(']')) {
        while (true) {
          VtBgSpan sp;
          if (!parseBgSpan(r, sp)) return false;
          row.bgs.push_back(sp);
          if (r.consume(',')) continue;
          if (!r.consume(']')) return false;
          break;
        }
      }
    } else if (k == "runs") {
      if (!r.consume('[')) return false;
      if (!r.consume(']')) {
        while (true) {
          VtRun run;
          if (!parseRun(r, run)) return false;
          row.runs.push_back(std::move(run));
          if (r.consume(',')) continue;
          if (!r.consume(']')) return false;
          break;
        }
      }
    } else if (!r.skipValue()) {
      return false;
    }
    if (r.consume(',')) continue;
    return r.consume('}');
  }
}

bool parseVtFrame(const char* data, size_t len, VtFrameData& frame) {
  JsonReader r(data, len);
  if (!r.consume('{')) return false;
  if (r.consume('}')) return true;
  while (true) {
    std::string k;
    if (!r.readString(k) || !r.consume(':')) return false;
    int64_t iv = 0;
    bool bv = false;
    if (k == "cols") { if (!r.readInt64(iv)) return false; frame.cols = static_cast<uint32_t>(std::max<int64_t>(0, iv)); }
    else if (k == "rows") { if (!r.readInt64(iv)) return false; frame.rows = static_cast<uint32_t>(std::max<int64_t>(0, iv)); }
    else if (k == "cx") { if (!r.readInt64(iv)) return false; frame.cx = static_cast<uint32_t>(std::max<int64_t>(0, iv)); }
    else if (k == "cy") { if (!r.readInt64(iv)) return false; frame.cy = static_cast<uint32_t>(std::max<int64_t>(0, iv)); }
    else if (k == "cvis") { if (!r.readBool(bv)) return false; frame.cvis = bv; }
    else if (k == "cstyle") { if (!r.readInt64(iv)) return false; frame.cstyle = static_cast<uint8_t>(iv & 0xFF); }
    else if (k == "cblink") { if (!r.readBool(bv)) return false; frame.cblink = bv; }
    else if (k == "sb_len") { if (!r.readInt64(iv)) return false; frame.sbLen = static_cast<uint64_t>(std::max<int64_t>(0, iv)); }
    else if (k == "scrollback") {
      if (!r.consume('[')) return false;
      if (!r.consume(']')) {
        while (true) {
          std::string line;
          if (!r.readString(line)) return false;
          frame.scrollback.push_back(std::move(line));
          if (r.consume(',')) continue;
          if (!r.consume(']')) return false;
          break;
        }
      }
    } else if (k == "lines") {
      if (!r.consume('[')) return false;
      if (!r.consume(']')) {
        while (true) {
          VtRow row;
          if (!parseRow(r, row)) return false;
          frame.lines.push_back(std::move(row));
          if (r.consume(',')) continue;
          if (!r.consume(']')) return false;
          break;
        }
      }
    } else if (!r.skipValue()) {
      return false;
    }
    if (r.consume(',')) continue;
    return r.consume('}');
  }
}

uint32_t dimArgb(uint32_t argb) {
  uint32_t a = argb & 0xFF000000u;
  uint32_t r = (((argb >> 16) & 0xFFu) * 2u) / 3u;
  uint32_t g = (((argb >> 8) & 0xFFu) * 2u) / 3u;
  uint32_t b = ((argb & 0xFFu) * 2u) / 3u;
  return a | (r << 16) | (g << 8) | b;
}

size_t utf8CharLen(unsigned char lead) {
  if (lead < 0x80u) return 1;
  if ((lead & 0xE0u) == 0xC0u) return 2;
  if ((lead & 0xF0u) == 0xE0u) return 3;
  if ((lead & 0xF8u) == 0xF0u) return 4;
  return 1;
}

void writeUtf8TextToRow(
    std::vector<CellData>& rowCells,
    uint32_t startCol,
    uint32_t endCol,
    const std::string& text,
    uint32_t fg,
    uint32_t bg,
    uint16_t flags) {
  uint32_t cols = static_cast<uint32_t>(rowCells.size());
  uint32_t clampedEnd = std::min(endCol, cols);
  for (uint32_t c = startCol; c < clampedEnd; ++c) {
    rowCells[c].fg = fg;
    rowCells[c].bg = bg;
    rowCells[c].flags = flags;
  }
  size_t pos = 0;
  uint32_t col = startCol;
  while (pos < text.size() && col < clampedEnd) {
    size_t clen = utf8CharLen(static_cast<unsigned char>(text[pos]));
    if (pos + clen > text.size()) clen = text.size() - pos;
    rowCells[col].text.assign(text, pos, clen);
    pos += clen;
    ++col;
  }
}

std::vector<uint8_t> buildSnapshot(Session& s) {
  size_t cap = std::max<size_t>(16384u, static_cast<size_t>(s.cols) * s.rows * 16u);
  std::vector<uint8_t> jsonBuf;
  int64_t n = 0;
  while (cap <= kMaxCellsJsonBytes) {
    jsonBuf.resize(cap);
    n = falq_vt_render_cells(
        s.raw.data(), s.raw.size(), s.cols, s.rows, jsonBuf.data(), jsonBuf.size());
    if (n != kErrBufferTooSmall) break;
    cap *= 2u;
  }

  VtFrameData frame;
  bool parsed = (n > 0) && parseVtFrame(reinterpret_cast<const char*>(jsonBuf.data()),
                                        static_cast<size_t>(n), frame);

  int64_t maxScroll = static_cast<int64_t>(frame.scrollback.size());
  if (s.scrollOffset < 0) s.scrollOffset = 0;
  if (s.scrollOffset > maxScroll) s.scrollOffset = maxScroll;

  uint32_t effectiveOffset = static_cast<uint32_t>(s.scrollOffset);
  bool cursorVisible = parsed ? frame.cvis : true;
  uint16_t cx = parsed ? static_cast<uint16_t>(std::min<uint32_t>(frame.cx, s.cols > 0 ? s.cols - 1 : 0)) : 0;
  uint32_t shiftedCy = (parsed ? frame.cy : 0u) + effectiveOffset;
  uint16_t cy = 0;
  if (shiftedCy >= s.rows) {
    cursorVisible = false;
  } else {
    cy = static_cast<uint16_t>(shiftedCy);
  }

  std::vector<uint8_t> out;
  out.reserve(32u + static_cast<size_t>(s.cols) * s.rows * 14u);
  pushU32(out, kSnapshotMagic);
  pushU16(out, kSnapshotVersion);
  pushU16(out, static_cast<uint16_t>(s.cols));
  pushU16(out, static_cast<uint16_t>(s.rows));
  pushU16(out, cx);
  pushU16(out, cy);
  pushU8(out, cursorVisible ? 1 : 0);
  pushU8(out, parsed ? frame.cstyle : 1);
  pushU8(out, (parsed && frame.cblink) ? 1 : 0);
  pushU8(out, 0);  // pad
  pushU32(out, s.fg);
  pushU32(out, s.bg);
  pushU32(out, s.cursor);

  std::string plainAcc;
  size_t sbCount = frame.scrollback.size();
  size_t startIdx = sbCount - static_cast<size_t>(effectiveOffset);

  std::vector<CellData> rowCells(s.cols);
  for (uint32_t r = 0; r < s.rows; ++r) {
    for (uint32_t c = 0; c < s.cols; ++c) {
      rowCells[c].fg = s.fg;
      rowCells[c].bg = s.bg;
      rowCells[c].flags = 0;
      rowCells[c].text.clear();
    }

    size_t idx = startIdx + r;
    if (parsed && idx < sbCount) {
      const std::string& sbLine = frame.scrollback[idx];
      writeUtf8TextToRow(rowCells, 0, s.cols, sbLine, s.fg, s.bg, 0);
    } else if (parsed) {
      size_t lineIdx = idx - sbCount;
      if (lineIdx < frame.lines.size()) {
        const VtRow& vrow = frame.lines[lineIdx];
        for (const auto& sp : vrow.bgs) {
          if (sp.bg < 0) continue;
          uint32_t bgArgb = 0xFF000000u | static_cast<uint32_t>(sp.bg);
          uint32_t endC = std::min(sp.end, s.cols);
          for (uint32_t c = sp.start; c < endC; ++c) {
            rowCells[c].bg = bgArgb;
          }
        }
        for (const auto& run : vrow.runs) {
          uint32_t runFg = (run.fg >= 0) ? (0xFF000000u | static_cast<uint32_t>(run.fg)) : s.fg;
          uint32_t runBg = (run.bg >= 0) ? (0xFF000000u | static_cast<uint32_t>(run.bg)) : s.bg;
          if ((run.flags & kVtFlagInverse) != 0) {
            std::swap(runFg, runBg);
          }
          if ((run.flags & kVtFlagDim) != 0) {
            runFg = dimArgb(runFg);
          }
          uint16_t canvasFlags = static_cast<uint16_t>(run.flags & kCanvasFlagMask);
          writeUtf8TextToRow(rowCells, run.start, run.end, run.text, runFg, runBg, canvasFlags);
        }
      }
    }

    if (r > 0) plainAcc.push_back('\n');
    size_t rowPlainStart = plainAcc.size();
    for (uint32_t c = 0; c < s.cols; ++c) {
      const CellData& cell = rowCells[c];
      pushU32(out, cell.fg);
      pushU32(out, cell.bg);
      pushU16(out, cell.flags);
      uint16_t tlen = static_cast<uint16_t>(std::min<size_t>(cell.text.size(), 65535u));
      pushU16(out, tlen);
      for (uint16_t i = 0; i < tlen; ++i) {
        pushU8(out, static_cast<uint8_t>(cell.text[i]));
      }
      if (tlen > 0) {
        plainAcc.append(cell.text, 0, tlen);
      } else {
        plainAcc.push_back(' ');
      }
    }
    while (plainAcc.size() > rowPlainStart && plainAcc.back() == ' ') {
      plainAcc.pop_back();
    }
  }

  s.lastPlain = std::move(plainAcc);
  return out;
}

}  // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeCreate(
    JNIEnv*, jclass, jint cols, jint rows, jint, jint,
    jint fg, jint bg, jint cursor, jintArray) {
  auto* s = new Session();
  s->cols = static_cast<uint32_t>(std::max(1, cols));
  s->rows = static_cast<uint32_t>(std::max(1, rows));
  s->fg = static_cast<uint32_t>(fg);
  s->bg = static_cast<uint32_t>(bg);
  s->cursor = static_cast<uint32_t>(cursor);
  return static_cast<jlong>(reinterpret_cast<intptr_t>(s));
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeDestroy(JNIEnv*, jclass, jlong handle) {
  delete fromHandle(handle);
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeFeed(JNIEnv* env, jclass, jlong handle, jbyteArray data) {
  auto* s = fromHandle(handle);
  if (!s) return env->NewByteArray(0);
  std::lock_guard lock(s->mutex);
  if (data) {
    jsize len = env->GetArrayLength(data);
    if (len > 0) {
      size_t oldSize = s->raw.size();
      s->raw.resize(oldSize + static_cast<size_t>(len));
      env->GetByteArrayRegion(data, 0, len, reinterpret_cast<jbyte*>(s->raw.data() + oldSize));
      if (s->raw.size() > kMaxRawBytes) {
        s->raw.erase(s->raw.begin(), s->raw.begin() + static_cast<ptrdiff_t>(s->raw.size() - kMaxRawBytes));
      }
    }
  }
  return env->NewByteArray(0);
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeResize(
    JNIEnv* env, jclass, jlong handle, jint cols, jint rows, jint, jint) {
  auto* s = fromHandle(handle);
  if (!s) return env->NewByteArray(0);
  std::lock_guard lock(s->mutex);
  s->cols = static_cast<uint32_t>(std::max(1, cols));
  s->rows = static_cast<uint32_t>(std::max(1, rows));
  return env->NewByteArray(0);
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeScroll(JNIEnv*, jclass, jlong handle, jint rows) {
  auto* s = fromHandle(handle);
  if (!s) return;
  std::lock_guard lock(s->mutex);
  s->scrollOffset = std::max<int64_t>(0, s->scrollOffset - static_cast<int64_t>(rows));
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeSetTheme(
    JNIEnv*, jclass, jlong handle, jint fg, jint bg, jint cursor, jintArray) {
  auto* s = fromHandle(handle);
  if (!s) return;
  std::lock_guard lock(s->mutex);
  s->fg = static_cast<uint32_t>(fg);
  s->bg = static_cast<uint32_t>(bg);
  s->cursor = static_cast<uint32_t>(cursor);
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeSnapshot(JNIEnv* env, jclass, jlong handle) {
  auto* s = fromHandle(handle);
  if (!s) return env->NewByteArray(0);
  std::lock_guard lock(s->mutex);
  return toJavaBytes(env, buildSnapshot(*s));
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeSelectWordAt(JNIEnv*, jclass, jlong, jint, jint) {
  return JNI_FALSE;
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeExtendSelection(JNIEnv*, jclass, jlong, jint, jint, jint, jint) {}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeSelectAll(JNIEnv*, jclass, jlong) {
  return JNI_TRUE;
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeClearSelection(JNIEnv*, jclass, jlong) {}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeGetSelectionText(JNIEnv* env, jclass, jlong handle) {
  auto* s = fromHandle(handle);
  if (!s) return nullptr;
  std::lock_guard lock(s->mutex);
  std::vector<uint8_t> bytes(s->lastPlain.begin(), s->lastPlain.end());
  return toJavaBytes(env, bytes);
}
