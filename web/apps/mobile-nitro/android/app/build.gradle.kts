plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

// CI writes the Firebase config for published builds; without it, push stays off.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

android {
  namespace = "sh.falq.mobile"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "sh.falq.mobile"
    minSdk = 26
    targetSdk = 36
    versionCode = providers.gradleProperty("nitroVersionCode").orNull?.toInt() ?: 1
    versionName = providers.gradleProperty("nitroVersionName").orNull ?: "1.0"
  }
  sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")

  // Per-ABI split APKs drop ~46.5 MB of unused x86_64 native libs from arm64-v8a release APKs.
  // Override with `-PfalqAbiSplits=false` (or automatically disabled for `bundle*` AAB tasks).
  val enableAbiSplits =
    providers.gradleProperty("falqAbiSplits").orNull?.toBooleanStrictOrNull()
      ?: !gradle.startParameter.taskNames.any { it.contains("bundle", ignoreCase = true) }
  if (enableAbiSplits) {
    // AGP rejects having both `defaultConfig.ndk.abiFilters` (set by `com.margelo.nitroui`) and `splits.abi`.
    defaultConfig.ndk.abiFilters.clear()
  }
  splits {
    abi {
      isEnable = enableAbiSplits
      reset()
      include("arm64-v8a", "x86_64")
      isUniversalApk = false
    }
  }

  // Compress native `.so` libraries in sideloaded Release APKs.
  packaging {
    jniLibs {
      useLegacyPackaging = true
    }
  }

  flavorDimensions += "tier"
  productFlavors {
    create("standard") {
      dimension = "tier"
      isDefault = true
    }
    create("full") {
      dimension = "tier"
    }
  }

  signingConfigs {
    getByName("debug") {
      storeFile = file("debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
    // Permanent SHA256withRSA release signing: prefer explicit env vars, then local ~/.falq keystore.
    val releaseKeystoreFile =
      System.getenv("FALQ_ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }?.let(::file)
        ?: System.getenv("NITRO_ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }?.let(::file)
        ?: File(System.getProperty("user.home"), ".falq/falq-release.keystore")
    if (releaseKeystoreFile.exists()) {
      val releaseStorePassword =
        System.getenv("FALQ_ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotBlank() }
          ?: System.getenv("NITRO_ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotBlank() }
          ?: "falqrelease2026"
      val releaseKeyAlias =
        System.getenv("FALQ_ANDROID_KEY_ALIAS")?.takeIf { it.isNotBlank() }
          ?: System.getenv("NITRO_ANDROID_KEY_ALIAS")?.takeIf { it.isNotBlank() }
          ?: "falq"
      val releaseKeyPassword =
        System.getenv("FALQ_ANDROID_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
          ?: System.getenv("NITRO_ANDROID_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
          ?: releaseStorePassword
      create("release") {
        storeFile = releaseKeystoreFile
        storePassword = releaseStorePassword
        keyAlias = releaseKeyAlias
        keyPassword = releaseKeyPassword
        enableV1Signing = false
        enableV2Signing = true
        enableV3Signing = true
      }
    }
  }
  buildTypes {
    getByName("debug") {
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro",
      )
      signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
