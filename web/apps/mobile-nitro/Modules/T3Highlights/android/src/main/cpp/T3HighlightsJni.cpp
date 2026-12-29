#include <jni.h>
#include <cstdint>

extern "C" JNIEXPORT jintArray JNICALL
Java_com_margelo_nitro_app_t3highlights_T3HighlightsNative_nativeTokenize(
    JNIEnv* env,
    jclass,
    jbyteArray,
    jint) {
  return env->NewIntArray(0);
}
