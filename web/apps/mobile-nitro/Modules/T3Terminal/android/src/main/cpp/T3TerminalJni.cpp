// Blood `pkg/vt`-backed terminal JNI bridge (`libfalq_core.so`) emitting T3VT v1 frames.
#include <jni.h>
#include <algorithm>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

extern "C" int64_t falq_vt_render_plain(
    const uint8_t* ptr, uint64_t len,
    uint32_t cols, uint32_t rows,
    uint8_t* out_ptr, uint64_t out_len);

namespace {

constexpr uint32_t kSnapshotMagic = 0x54563354;
constexpr uint16_t kSnapshotVersion = 1;
constexpr size_t kMaxRawBytes = 256u * 1024u;

struct Session {
  uint32_t cols = 80;
  uint32_t rows = 24;
  uint32_t fg = 0xFFE4E4E7;
  uint32_t bg = 0xFF09090B;
  uint32_t cursor = 0xFF60A5FA;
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

std::vector<uint8_t> buildSnapshot(Session& s) {
  std::vector<uint8_t> plainBuf(std::max<size_t>(8192u, static_cast<size_t>(s.cols) * s.rows * 4u));
  int64_t n = falq_vt_render_plain(s.raw.data(), s.raw.size(), s.cols, s.rows, plainBuf.data(), plainBuf.size());
  std::string plain = (n > 0) ? std::string(reinterpret_cast<const char*>(plainBuf.data()), static_cast<size_t>(n)) : std::string();
  s.lastPlain = plain;

  std::vector<std::string> lines;
  size_t start = 0;
  while (start <= plain.size()) {
    size_t nl = plain.find('\n', start);
    if (nl == std::string::npos) {
      lines.push_back(plain.substr(start));
      break;
    }
    lines.push_back(plain.substr(start, nl - start));
    start = nl + 1;
  }

  std::vector<uint8_t> out;
  out.reserve(32u + static_cast<size_t>(s.cols) * s.rows * 14u);
  pushU32(out, kSnapshotMagic);
  pushU16(out, kSnapshotVersion);
  pushU16(out, static_cast<uint16_t>(s.cols));
  pushU16(out, static_cast<uint16_t>(s.rows));
  uint16_t cy = lines.empty() ? 0 : static_cast<uint16_t>(std::min<size_t>(lines.size() - 1, s.rows - 1));
  uint16_t cx = lines.empty() ? 0 : static_cast<uint16_t>(std::min<size_t>(lines[cy].size(), s.cols - 1));
  pushU16(out, cx);
  pushU16(out, cy);
  pushU8(out, 1);  // cursorVisible
  pushU8(out, 0);  // cursorStyle
  pushU8(out, 0);  // cursorBlinking
  pushU8(out, 0);  // pad
  pushU32(out, s.fg);
  pushU32(out, s.bg);
  pushU32(out, s.cursor);

  for (uint32_t r = 0; r < s.rows; ++r) {
    const std::string& line = (r < lines.size()) ? lines[r] : std::string();
    for (uint32_t c = 0; c < s.cols; ++c) {
      pushU32(out, s.fg);
      pushU32(out, s.bg);
      pushU16(out, 0);
      if (c < line.size() && static_cast<unsigned char>(line[c]) < 0x80) {
        pushU16(out, 1);
        pushU8(out, static_cast<uint8_t>(line[c]));
      } else {
        pushU16(out, 0);
      }
    }
  }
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
  return toJavaBytes(env, buildSnapshot(*s));
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeResize(
    JNIEnv* env, jclass, jlong handle, jint cols, jint rows, jint, jint) {
  auto* s = fromHandle(handle);
  if (!s) return env->NewByteArray(0);
  std::lock_guard lock(s->mutex);
  s->cols = static_cast<uint32_t>(std::max(1, cols));
  s->rows = static_cast<uint32_t>(std::max(1, rows));
  return toJavaBytes(env, buildSnapshot(*s));
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_app_t3terminal_GhosttyBridge_nativeScroll(JNIEnv*, jclass, jlong, jint) {}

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
