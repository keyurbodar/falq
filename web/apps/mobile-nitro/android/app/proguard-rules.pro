# R8 / ProGuard keep rules for Falq Android Release builds.

# Keep all JNI native methods and classes that declare them.
-keepclasseswithmembernames class * {
  native <methods>;
}

# Keep Nitro Core, Nitrogen-generated specs, HybridObjects, and JNI bindings.
-keep class com.margelo.nitro.** { *; }
-keep interface com.margelo.nitro.** { *; }
-keep class com.margelo.nitroui.** { *; }
-keep interface com.margelo.nitroui.** { *; }
-keep class com.facebook.jni.** { *; }
-keep @com.facebook.proguard.annotations.DoNotStrip class * { *; }
-keepclassmembers class * {
  @com.facebook.proguard.annotations.DoNotStrip *;
}

# Keep Falq native bridges, OS services, widgets, and MainActivity.
-keep class sh.falq.** { *; }
-keep interface sh.falq.** { *; }

# Keep kotlinx.serialization runtime and generated serializers.
-keepattributes *Annotation*, InnerClasses
-keep,includedescriptorclasses class kotlinx.serialization.** { *; }
-keepclassmembers class kotlinx.serialization.json.** {
  *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
  kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class **$$serializer { *; }
-keepclassmembers class * {
  @kotlinx.serialization.Serializable <fields>;
}
-keepclassmembers class * {
  kotlinx.serialization.KSerializer serializer(...);
}

# Keep Kotlin metadata and coroutines internals used by reflection/serialization.
-keep class kotlin.Metadata { *; }
-keepclassmembers class kotlinx.coroutines.** {
  volatile <fields>;
}

# Keep AndroidX BiometricPrompt callbacks.
-keep class androidx.biometric.** { *; }

# Suppress benign optional dependency warnings from OkHttp / Conscrypt / Play / Firebase.
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn com.facebook.proguard.annotations.**
-dontwarn javax.annotation.**
