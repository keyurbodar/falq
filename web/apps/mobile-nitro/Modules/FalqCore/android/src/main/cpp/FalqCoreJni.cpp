#include <jni.h>
#include <cstdint>
#include <string>
#include <vector>

// Symbols exported by Blood's pure-Blood `libfalq_core.so` (`pkg/falq-core-cabi`).
extern "C" {
  uint32_t falq_core_abi_version(void);
  int64_t falq_parse_pair_uri(const uint8_t* ptr, uint64_t len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_validate_lua_ui(const uint8_t* ptr, uint64_t len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_validate_theme(
      const uint8_t* id_ptr, uint64_t id_len,
      const uint8_t* json_ptr, uint64_t json_len,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_ws_resume_url(
      const uint8_t* ptr, uint64_t len,
      uint64_t epoch, uint64_t seq,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_vt_render_plain(
      const uint8_t* ptr, uint64_t len,
      uint32_t cols, uint32_t rows,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_vt_render_html(
      const uint8_t* ptr, uint64_t len,
      uint32_t cols, uint32_t rows,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_highlight_json(
      const uint8_t* code_ptr, uint64_t code_len,
      const uint8_t* lang_ptr, uint64_t lang_len,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_diff_unified(
      const uint8_t* old_ptr, uint64_t old_len,
      const uint8_t* new_ptr, uint64_t new_len,
      uint32_t context,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_md_render_html(const uint8_t* ptr, uint64_t len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_mermaid_render_svg(const uint8_t* ptr, uint64_t len, uint8_t* out_ptr, uint64_t out_len);
  uint64_t falq_live_hash_scope(const uint8_t* ptr, uint64_t len);
  uint32_t falq_live_plugin_table_id(
      const uint8_t* plugin_ptr, uint64_t plugin_len,
      const uint8_t* table_ptr, uint64_t table_len);
  int64_t falq_live_replica_apply(const uint8_t* req_ptr, uint64_t req_len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_live_pack_splice(const uint8_t* json_ptr, uint64_t json_len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_live_unpack_splice(const uint8_t* packed_ptr, uint64_t packed_len, uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_mirror_apply_commit(
      const uint8_t* db_path_ptr, uint64_t db_path_len,
      const uint8_t* commit_json_ptr, uint64_t commit_json_len,
      uint8_t* out_ptr, uint64_t out_len);
  int64_t falq_mirror_list_rows(
      const uint8_t* db_path_ptr, uint64_t db_path_len,
      uint32_t table_id,
      const uint8_t* scope_ptr, uint64_t scope_len,
      uint8_t* out_ptr, uint64_t out_len);
}

namespace {

constexpr int64_t ERR_BUFFER_TOO_SMALL = -3;
constexpr size_t MAX_OUT_BYTES = 16u * 1024u * 1024u;

std::string fromJString(JNIEnv* env, jstring value) {
  if (!value) return {};
  const char* chars = env->GetStringUTFChars(value, nullptr);
  if (!chars) return {};
  std::string out(chars);
  env->ReleaseStringUTFChars(value, chars);
  return out;
}

template <typename Fn>
jstring invokeGrowing(JNIEnv* env, size_t initialCap, Fn&& fn) {
  size_t cap = initialCap;
  while (cap <= MAX_OUT_BYTES) {
    std::vector<uint8_t> buf(cap);
    int64_t n = fn(buf.data(), static_cast<uint64_t>(buf.size()));
    if (n >= 0) {
      std::string s(reinterpret_cast<const char*>(buf.data()), static_cast<size_t>(n));
      return env->NewStringUTF(s.c_str());
    }
    if (n != ERR_BUFFER_TOO_SMALL) {
      return nullptr;
    }
    cap *= 2u;
  }
  return nullptr;
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeAbiVersion(JNIEnv*, jclass) {
  return static_cast<jint>(falq_core_abi_version());
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeParsePairUri(JNIEnv* env, jclass, jstring uri) {
  std::string u = fromJString(env, uri);
  return invokeGrowing(env, 512u, [&](uint8_t* out, uint64_t cap) {
    return falq_parse_pair_uri(reinterpret_cast<const uint8_t*>(u.data()), u.size(), out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeValidateLuaUi(JNIEnv* env, jclass, jstring json) {
  std::string s = fromJString(env, json);
  return invokeGrowing(env, std::max<size_t>(1024u, s.size() * 2u), [&](uint8_t* out, uint64_t cap) {
    return falq_validate_lua_ui(reinterpret_cast<const uint8_t*>(s.data()), s.size(), out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeValidateTheme(JNIEnv* env, jclass, jstring id, jstring json) {
  std::string i = fromJString(env, id);
  std::string j = fromJString(env, json);
  return invokeGrowing(env, std::max<size_t>(1024u, j.size() * 2u), [&](uint8_t* out, uint64_t cap) {
    return falq_validate_theme(
        reinterpret_cast<const uint8_t*>(i.data()), i.size(),
        reinterpret_cast<const uint8_t*>(j.data()), j.size(),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeWsResumeUrl(JNIEnv* env, jclass, jstring baseUrl, jlong epoch, jlong seq) {
  std::string b = fromJString(env, baseUrl);
  return invokeGrowing(env, 512u, [&](uint8_t* out, uint64_t cap) {
    return falq_ws_resume_url(
        reinterpret_cast<const uint8_t*>(b.data()), b.size(),
        static_cast<uint64_t>(epoch), static_cast<uint64_t>(seq),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeVtRenderPlain(JNIEnv* env, jclass, jstring ansi, jint cols, jint rows) {
  std::string a = fromJString(env, ansi);
  return invokeGrowing(env, std::max<size_t>(4096u, a.size() * 2u), [&](uint8_t* out, uint64_t cap) {
    return falq_vt_render_plain(
        reinterpret_cast<const uint8_t*>(a.data()), a.size(),
        static_cast<uint32_t>(cols), static_cast<uint32_t>(rows),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeVtRenderHtml(JNIEnv* env, jclass, jstring ansi, jint cols, jint rows) {
  std::string a = fromJString(env, ansi);
  return invokeGrowing(env, std::max<size_t>(8192u, a.size() * 4u), [&](uint8_t* out, uint64_t cap) {
    return falq_vt_render_html(
        reinterpret_cast<const uint8_t*>(a.data()), a.size(),
        static_cast<uint32_t>(cols), static_cast<uint32_t>(rows),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeHighlightJson(JNIEnv* env, jclass, jstring code, jstring lang) {
  std::string c = fromJString(env, code);
  std::string l = fromJString(env, lang);
  return invokeGrowing(env, std::max<size_t>(4096u, c.size() * 4u), [&](uint8_t* out, uint64_t cap) {
    return falq_highlight_json(
        reinterpret_cast<const uint8_t*>(c.data()), c.size(),
        reinterpret_cast<const uint8_t*>(l.data()), l.size(),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeDiffUnified(JNIEnv* env, jclass, jstring oldStr, jstring newStr, jint ctx) {
  std::string o = fromJString(env, oldStr);
  std::string n = fromJString(env, newStr);
  return invokeGrowing(env, std::max<size_t>(4096u, (o.size() + n.size()) * 2u), [&](uint8_t* out, uint64_t cap) {
    return falq_diff_unified(
        reinterpret_cast<const uint8_t*>(o.data()), o.size(),
        reinterpret_cast<const uint8_t*>(n.data()), n.size(),
        static_cast<uint32_t>(ctx),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeMdRenderHtml(JNIEnv* env, jclass, jstring md) {
  std::string m = fromJString(env, md);
  return invokeGrowing(env, std::max<size_t>(4096u, m.size() * 3u), [&](uint8_t* out, uint64_t cap) {
    return falq_md_render_html(reinterpret_cast<const uint8_t*>(m.data()), m.size(), out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeRenderMermaidSvg(JNIEnv* env, jclass, jstring source) {
  std::string s = fromJString(env, source);
  return invokeGrowing(env, std::max<size_t>(8192u, s.size() * 8u), [&](uint8_t* out, uint64_t cap) {
    return falq_mermaid_render_svg(reinterpret_cast<const uint8_t*>(s.data()), s.size(), out, cap);
  });
}

extern "C" JNIEXPORT jlong JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeLiveHashScope(JNIEnv* env, jclass, jstring scope) {
  std::string s = fromJString(env, scope);
  return static_cast<jlong>(falq_live_hash_scope(reinterpret_cast<const uint8_t*>(s.data()), s.size()));
}

extern "C" JNIEXPORT jint JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeLivePluginTableId(JNIEnv* env, jclass, jstring pluginId, jstring tableName) {
  std::string p = fromJString(env, pluginId);
  std::string t = fromJString(env, tableName);
  return static_cast<jint>(falq_live_plugin_table_id(
      reinterpret_cast<const uint8_t*>(p.data()), p.size(),
      reinterpret_cast<const uint8_t*>(t.data()), t.size()));
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeLiveReplicaApply(JNIEnv* env, jclass, jstring reqJson) {
  std::string r = fromJString(env, reqJson);
  return invokeGrowing(env, std::max<size_t>(1024u, r.size() * 2u), [&](uint8_t* out, uint64_t cap) {
    return falq_live_replica_apply(reinterpret_cast<const uint8_t*>(r.data()), r.size(), out, cap);
  });
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeLivePackSplice(JNIEnv* env, jclass, jstring jsonStr) {
  std::string j = fromJString(env, jsonStr);
  size_t cap = std::max<size_t>(512u, j.size() + 64u);
  while (cap <= MAX_OUT_BYTES) {
    std::vector<uint8_t> buf(cap);
    int64_t n = falq_live_pack_splice(reinterpret_cast<const uint8_t*>(j.data()), j.size(), buf.data(), cap);
    if (n >= 0) {
      jbyteArray arr = env->NewByteArray(static_cast<jsize>(n));
      if (arr && n > 0) env->SetByteArrayRegion(arr, 0, static_cast<jsize>(n), reinterpret_cast<const jbyte*>(buf.data()));
      return arr;
    }
    if (n != ERR_BUFFER_TOO_SMALL) return nullptr;
    cap *= 2u;
  }
  return nullptr;
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeLiveUnpackSplice(JNIEnv* env, jclass, jbyteArray packed) {
  if (!packed) return nullptr;
  jsize len = env->GetArrayLength(packed);
  std::vector<uint8_t> in(static_cast<size_t>(len));
  if (len > 0) env->GetByteArrayRegion(packed, 0, len, reinterpret_cast<jbyte*>(in.data()));
  return invokeGrowing(env, std::max<size_t>(1024u, static_cast<size_t>(len) * 3u), [&](uint8_t* out, uint64_t cap) {
    return falq_live_unpack_splice(in.data(), in.size(), out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeMirrorApplyCommit(JNIEnv* env, jclass, jstring dbPath, jstring commitJson) {
  std::string p = fromJString(env, dbPath);
  std::string c = fromJString(env, commitJson);
  return invokeGrowing(env, 1024u, [&](uint8_t* out, uint64_t cap) {
    return falq_mirror_apply_commit(
        reinterpret_cast<const uint8_t*>(p.data()), p.size(),
        reinterpret_cast<const uint8_t*>(c.data()), c.size(),
        out, cap);
  });
}

extern "C" JNIEXPORT jstring JNICALL
Java_sh_falq_core_FalqCoreBridge_nativeMirrorListRows(JNIEnv* env, jclass, jstring dbPath, jint tableId, jstring scope) {
  std::string p = fromJString(env, dbPath);
  std::string s = fromJString(env, scope);
  return invokeGrowing(env, 4096u, [&](uint8_t* out, uint64_t cap) {
    return falq_mirror_list_rows(
        reinterpret_cast<const uint8_t*>(p.data()), p.size(),
        static_cast<uint32_t>(tableId),
        reinterpret_cast<const uint8_t*>(s.data()), s.size(),
        out, cap);
  });
}
