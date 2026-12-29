package sh.falq.os

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.provider.AlarmClock
import android.provider.CallLog
import android.provider.MediaStore
import android.provider.Telephony
import androidx.core.content.ContextCompat
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

/**
 * Runtime-permission-guarded Android OS context sensors.
 * Never crashes when permissions are absent or stripped in `standard` flavor;
 * returns structured `{ "ok": false, "reason": "permission_denied" }` JSON instead.
 */
object FalqContextSensors {
  private const val MAX_LIMIT = 100
  private const val MAX_PHOTO_LIMIT = 50
  private const val MAX_OCR_PHOTOS = 5
  private const val OCR_TIMEOUT_MS = 2_500L
  private const val LOCATION_STALE_WINDOW_MS = 2 * 60 * 1_000L
  private const val HEALTH_CONNECT_PACKAGE = "com.google.android.apps.healthdata"

  private fun errorJson(reason: String, detail: String? = null): String =
    JSONObject()
      .apply {
        put("ok", false)
        put("reason", reason)
        if (!detail.isNullOrBlank()) put("detail", detail)
      }
      .toString()

  private fun hasPermission(context: Context, permission: String): Boolean =
    runCatching {
      ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)

  private fun clampLimit(limit: Double, max: Int, defaultVal: Int = 20): Int {
    if (!limit.isFinite()) return defaultVal
    val asInt = limit.toInt()
    return if (asInt <= 0) defaultVal else asInt.coerceIn(1, max)
  }

  fun readNotifications(context: Context, limit: Double): String {
    if (!FalqNotificationListener.isEnabled(context)) {
      return errorJson("permission_denied", "Notification listener access is not enabled")
    }
    return try {
      val clamped = clampLimit(limit, FalqNotificationListener.MAX_BUFFER_SIZE, 20)
      val records = FalqNotificationListener.snapshot(clamped)
      JSONObject()
        .apply {
          put("ok", true)
          put("connected", FalqNotificationListener.connected)
          put("count", records.size)
          put("notifications", FalqNotificationListener.toJsonArray(records))
        }
        .toString()
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }
  }

  fun readSms(context: Context, limit: Double): String {
    if (!hasPermission(context, Manifest.permission.READ_SMS)) {
      return errorJson("permission_denied")
    }
    val clamped = clampLimit(limit, MAX_LIMIT, 20)
    val projection =
      arrayOf(
        Telephony.Sms._ID,
        Telephony.Sms.ADDRESS,
        Telephony.Sms.BODY,
        Telephony.Sms.DATE,
        Telephony.Sms.TYPE,
        Telephony.Sms.READ,
      )
    return try {
      val messages = JSONArray()
      context.contentResolver
        .query(
          Telephony.Sms.CONTENT_URI,
          projection,
          null,
          null,
          "${Telephony.Sms.DATE} DESC",
        )
        ?.use { cursor ->
          while (cursor.moveToNext() && messages.length() < clamped) {
            val body = cursor.getString(2).orEmpty()
            val otp = FalqNotificationListener.extractOtp(body)
            messages.put(
              JSONObject().apply {
                put("id", cursor.getLong(0))
                put("address", cursor.getString(1).orEmpty())
                put("body", body)
                put("timestampMs", cursor.getLong(3))
                put("type", smsTypeName(cursor.getInt(4)))
                put("read", cursor.getInt(5) != 0)
                put("otp", otp ?: JSONObject.NULL)
              },
            )
          }
        }
      JSONObject()
        .apply {
          put("ok", true)
          put("count", messages.length())
          put("messages", messages)
        }
        .toString()
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }
  }

  fun readCallLogs(context: Context, limit: Double): String {
    if (!hasPermission(context, Manifest.permission.READ_CALL_LOG)) {
      return errorJson("permission_denied")
    }
    val clamped = clampLimit(limit, MAX_LIMIT, 20)
    val projection =
      arrayOf(
        CallLog.Calls._ID,
        CallLog.Calls.NUMBER,
        CallLog.Calls.CACHED_NAME,
        CallLog.Calls.TYPE,
        CallLog.Calls.DATE,
        CallLog.Calls.DURATION,
      )
    return try {
      val calls = JSONArray()
      context.contentResolver
        .query(
          CallLog.Calls.CONTENT_URI,
          projection,
          null,
          null,
          "${CallLog.Calls.DATE} DESC",
        )
        ?.use { cursor ->
          while (cursor.moveToNext() && calls.length() < clamped) {
            calls.put(
              JSONObject().apply {
                put("id", cursor.getLong(0))
                put("number", cursor.getString(1).orEmpty())
                put("name", cursor.getString(2).orEmpty())
                put("type", callTypeName(cursor.getInt(3)))
                put("timestampMs", cursor.getLong(4))
                put("durationSeconds", cursor.getLong(5))
              },
            )
          }
        }
      JSONObject()
        .apply {
          put("ok", true)
          put("count", calls.length())
          put("calls", calls)
        }
        .toString()
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }
  }

  fun getClipboard(context: Context): String =
    try {
      val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      if (manager == null) {
        errorJson("unavailable", "ClipboardManager unavailable")
      } else {
        val clip = manager.primaryClip
        val hasClip = clip != null && clip.itemCount > 0
        val text =
          if (hasClip) {
            clip!!.getItemAt(0).coerceToText(context)?.toString().orEmpty()
          } else {
            ""
          }
        val mimeType =
          if (hasClip && clip!!.description.mimeTypeCount > 0) {
            clip.description.getMimeType(0)
          } else {
            ""
          }
        JSONObject()
          .apply {
            put("ok", true)
            put("hasClip", hasClip)
            put("text", text)
            put("mimeType", mimeType)
          }
          .toString()
      }
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }

  fun setClipboard(context: Context, text: String): Boolean =
    runCatching {
      val manager =
        context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          ?: return false
      manager.setPrimaryClip(ClipData.newPlainText("Falq", text))
      true
    }.getOrDefault(false)

  @SuppressLint("MissingPermission")
  fun getLocation(context: Context): String {
    val hasFine = hasPermission(context, Manifest.permission.ACCESS_FINE_LOCATION)
    val hasCoarse = hasPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
    if (!hasFine && !hasCoarse) {
      return errorJson("permission_denied")
    }

    val manager =
      context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        ?: return errorJson("unavailable", "LocationManager unavailable")

    return try {
      val candidateProviders = LinkedHashSet<String>()
      runCatching { manager.getProviders(true) }.getOrNull()?.let { candidateProviders.addAll(it) }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        candidateProviders.add(LocationManager.FUSED_PROVIDER)
      }
      candidateProviders.add(LocationManager.GPS_PROVIDER)
      candidateProviders.add(LocationManager.NETWORK_PROVIDER)
      candidateProviders.add(LocationManager.PASSIVE_PROVIDER)

      var best: Location? = null
      for (provider in candidateProviders) {
        val loc = runCatching { manager.getLastKnownLocation(provider) }.getOrNull() ?: continue
        best = pickBetterLocation(best, loc)
      }

      val resolved = best ?: return errorJson("no_fix", "No last-known location fix available")
      JSONObject()
        .apply {
          put("ok", true)
          put("latitude", resolved.latitude)
          put("longitude", resolved.longitude)
          put("accuracyMeters", resolved.accuracy.toDouble())
          put("altitudeMeters", if (resolved.hasAltitude()) resolved.altitude else JSONObject.NULL)
          put("bearing", if (resolved.hasBearing()) resolved.bearing.toDouble() else JSONObject.NULL)
          put("speedMps", if (resolved.hasSpeed()) resolved.speed.toDouble() else JSONObject.NULL)
          put("provider", resolved.provider.orEmpty())
          put("timestampMs", resolved.time)
        }
        .toString()
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }
  }

  fun queryRecentPhotos(context: Context, limit: Double): String {
    if (!hasPhotoReadPermission(context)) {
      return errorJson("permission_denied")
    }
    val clamped = clampLimit(limit, MAX_PHOTO_LIMIT, 10)
    val projection =
      buildList {
        add(MediaStore.Images.Media._ID)
        add(MediaStore.Images.Media.DISPLAY_NAME)
        add(MediaStore.Images.Media.MIME_TYPE)
        add(MediaStore.Images.Media.SIZE)
        add(MediaStore.Images.Media.DATE_TAKEN)
        add(MediaStore.Images.Media.DATE_ADDED)
        add(MediaStore.Images.Media.WIDTH)
        add(MediaStore.Images.Media.HEIGHT)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          add(MediaStore.Images.Media.RELATIVE_PATH)
        }
      }.toTypedArray()

    return try {
      val ocrHelper = ReflectiveMlKitOcr.tryCreate()
      val photos = JSONArray()
      var ocrAttempted = 0
      try {
        context.contentResolver
          .query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            "${MediaStore.Images.Media.DATE_ADDED} DESC",
          )
          ?.use { cursor ->
            val idIdx = cursor.getColumnIndex(MediaStore.Images.Media._ID)
            val nameIdx = cursor.getColumnIndex(MediaStore.Images.Media.DISPLAY_NAME)
            val mimeIdx = cursor.getColumnIndex(MediaStore.Images.Media.MIME_TYPE)
            val sizeIdx = cursor.getColumnIndex(MediaStore.Images.Media.SIZE)
            val takenIdx = cursor.getColumnIndex(MediaStore.Images.Media.DATE_TAKEN)
            val addedIdx = cursor.getColumnIndex(MediaStore.Images.Media.DATE_ADDED)
            val widthIdx = cursor.getColumnIndex(MediaStore.Images.Media.WIDTH)
            val heightIdx = cursor.getColumnIndex(MediaStore.Images.Media.HEIGHT)
            val relPathIdx =
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Images.Media.RELATIVE_PATH)
              } else {
                -1
              }

            while (cursor.moveToNext() && photos.length() < clamped) {
              if (idIdx < 0) continue
              val id = cursor.getLong(idIdx)
              val uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
              val dateTaken = if (takenIdx >= 0) cursor.getLong(takenIdx) else 0L
              val dateAddedSec = if (addedIdx >= 0) cursor.getLong(addedIdx) else 0L
              val timestampMs = if (dateTaken > 0L) dateTaken else dateAddedSec * 1_000L

              val ocrText =
                if (ocrHelper != null && ocrAttempted < MAX_OCR_PHOTOS) {
                  ocrAttempted += 1
                  ocrHelper.recognizeText(context, uri)
                } else {
                  null
                }

              photos.put(
                JSONObject().apply {
                  put("id", id)
                  put("uri", uri.toString())
                  put("displayName", if (nameIdx >= 0) cursor.getString(nameIdx).orEmpty() else "")
                  put("mimeType", if (mimeIdx >= 0) cursor.getString(mimeIdx).orEmpty() else "")
                  put("sizeBytes", if (sizeIdx >= 0) cursor.getLong(sizeIdx) else 0L)
                  put("timestampMs", timestampMs)
                  put("width", if (widthIdx >= 0) cursor.getInt(widthIdx) else 0)
                  put("height", if (heightIdx >= 0) cursor.getInt(heightIdx) else 0)
                  if (relPathIdx >= 0) {
                    put("relativePath", cursor.getString(relPathIdx).orEmpty())
                  }
                  put("ocrText", ocrText ?: JSONObject.NULL)
                },
              )
            }
          }
      } finally {
        ocrHelper?.close()
      }

      JSONObject()
        .apply {
          put("ok", true)
          put("ocrAvailable", ocrHelper != null)
          put("count", photos.length())
          put("photos", photos)
        }
        .toString()
    } catch (_: SecurityException) {
      errorJson("permission_denied")
    } catch (t: Throwable) {
      errorJson("error", t.message)
    }
  }

  fun createAlarm(context: Context, hour: Double, minute: Double, label: String): Boolean {
    if (!hour.isFinite() || !minute.isFinite()) return false
    val h = hour.toInt()
    val m = minute.toInt()
    if (h !in 0..23 || m !in 0..59) return false

    val intent =
      Intent(AlarmClock.ACTION_SET_ALARM).apply {
        putExtra(AlarmClock.EXTRA_HOUR, h)
        putExtra(AlarmClock.EXTRA_MINUTES, m)
        val cleanLabel = label.trim()
        if (cleanLabel.isNotEmpty()) {
          putExtra(AlarmClock.EXTRA_MESSAGE, cleanLabel)
        }
        putExtra(AlarmClock.EXTRA_SKIP_UI, false)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }

    return runCatching {
      context.startActivity(intent)
      true
    }.getOrDefault(false)
  }

  fun probeHealthConnect(context: Context): String {
    val apiLevel = Build.VERSION.SDK_INT
    // 1. Check Jetpack HealthConnectClient via reflection if present on classpath.
    val sdkStatus =
      runCatching {
        val clientClass = Class.forName("androidx.health.connect.client.HealthConnectClient")
        val method = clientClass.getMethod("getSdkStatus", Context::class.java)
        method.invoke(null, context) as? Int
      }.getOrNull()

    if (sdkStatus != null) {
      // HealthConnectClient.SDK_AVAILABLE = 3, SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED = 2, SDK_UNAVAILABLE = 1
      val available = sdkStatus == 3
      val status =
        when (sdkStatus) {
          3 -> "available"
          2 -> "provider_update_required"
          else -> "unavailable"
        }
      return JSONObject()
        .apply {
          put("ok", true)
          put("available", available)
          put("status", status)
          put("provider", "sdk")
          put("sdkPresent", true)
          put("apiLevel", apiLevel)
        }
        .toString()
    }

    // 2. Android 14+ (API 34+): Health Connect is integrated into the platform.
    if (apiLevel >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val platformService =
        runCatching { context.getSystemService("healthconnect") != null }.getOrDefault(false)
      return JSONObject()
        .apply {
          put("ok", true)
          put("available", platformService)
          put("status", if (platformService) "available" else "unavailable")
          put("provider", if (platformService) "platform" else "none")
          put("sdkPresent", false)
          put("apiLevel", apiLevel)
        }
        .toString()
    }

    // 3. Android 9–13: check whether the standalone Health Connect provider APK is installed.
    val installed =
      runCatching {
        if (apiLevel >= Build.VERSION_CODES.TIRAMISU) {
          context.packageManager.getPackageInfo(
            HEALTH_CONNECT_PACKAGE,
            PackageManager.PackageInfoFlags.of(0L),
          )
        } else {
          @Suppress("DEPRECATION")
          context.packageManager.getPackageInfo(HEALTH_CONNECT_PACKAGE, 0)
        }
        true
      }.getOrDefault(false)

    return JSONObject()
      .apply {
        put("ok", true)
        put("available", installed)
        put("status", if (installed) "available" else "unavailable")
        put("provider", if (installed) "healthdata_app" else "none")
        put("sdkPresent", false)
        put("apiLevel", apiLevel)
      }
      .toString()
  }

  fun probeAppFunctions(context: Context): String {
    val apiLevel = Build.VERSION.SDK_INT
    if (apiLevel < 36) {
      return JSONObject()
        .apply {
          put("ok", true)
          put("supported", false)
          put("apiLevel", apiLevel)
          put("reason", "requires_api_36")
        }
        .toString()
    }

    return try {
      val managerClass = Class.forName("android.app.appfunctions.AppFunctionManager")
      val service =
        runCatching { context.getSystemService(managerClass) }.getOrNull()
          ?: runCatching { context.getSystemService("app_function") }.getOrNull()
      val supported = service != null
      val methods =
        JSONArray().apply {
          managerClass.methods
            .map { it.name }
            .distinct()
            .filter {
              it.contains("AppFunction", ignoreCase = true) ||
                it.contains("Function", ignoreCase = true)
            }
            .sorted()
            .forEach { put(it) }
        }
      JSONObject()
        .apply {
          put("ok", true)
          put("supported", supported)
          put("apiLevel", apiLevel)
          put("managerClass", managerClass.name)
          put("serviceAvailable", supported)
          put("methods", methods)
          if (!supported) put("reason", "service_unavailable")
        }
        .toString()
    } catch (_: ClassNotFoundException) {
      JSONObject()
        .apply {
          put("ok", true)
          put("supported", false)
          put("apiLevel", apiLevel)
          put("reason", "class_not_found")
        }
        .toString()
    } catch (t: Throwable) {
      JSONObject()
        .apply {
          put("ok", true)
          put("supported", false)
          put("apiLevel", apiLevel)
          put("reason", t.javaClass.simpleName)
        }
        .toString()
    }
  }

  private fun hasPhotoReadPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      if (hasPermission(context, Manifest.permission.READ_MEDIA_IMAGES) ||
        hasPermission(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
      ) {
        return true
      }
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      if (hasPermission(context, Manifest.permission.READ_MEDIA_IMAGES)) {
        return true
      }
    } else {
      if (hasPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE)) {
        return true
      }
    }
    return false
  }

  private fun pickBetterLocation(current: Location?, candidate: Location): Location {
    if (current == null) return candidate
    val timeDelta = candidate.time - current.time
    val significantlyNewer = timeDelta > LOCATION_STALE_WINDOW_MS
    val significantlyOlder = timeDelta < -LOCATION_STALE_WINDOW_MS
    if (significantlyNewer) return candidate
    if (significantlyOlder) return current

    val accuracyDelta = candidate.accuracy - current.accuracy
    if (accuracyDelta < 0f) return candidate
    if (timeDelta > 0 && accuracyDelta <= 200f) return candidate
    return current
  }

  private fun smsTypeName(type: Int): String =
    when (type) {
      Telephony.Sms.MESSAGE_TYPE_INBOX -> "inbox"
      Telephony.Sms.MESSAGE_TYPE_SENT -> "sent"
      Telephony.Sms.MESSAGE_TYPE_DRAFT -> "draft"
      Telephony.Sms.MESSAGE_TYPE_OUTBOX -> "outbox"
      Telephony.Sms.MESSAGE_TYPE_FAILED -> "failed"
      Telephony.Sms.MESSAGE_TYPE_QUEUED -> "queued"
      else -> "other"
    }

  private fun callTypeName(type: Int): String =
    when (type) {
      CallLog.Calls.INCOMING_TYPE -> "incoming"
      CallLog.Calls.OUTGOING_TYPE -> "outgoing"
      CallLog.Calls.MISSED_TYPE -> "missed"
      CallLog.Calls.VOICEMAIL_TYPE -> "voicemail"
      CallLog.Calls.REJECTED_TYPE -> "rejected"
      CallLog.Calls.BLOCKED_TYPE -> "blocked"
      else -> "unknown"
    }

  /**
   * Optional zero-dependency reflective wrapper around ML Kit TextRecognition.
   * Silently unavailable when ML Kit is not bundled in the app flavor.
   */
  private class ReflectiveMlKitOcr private constructor(
    private val recognizer: Any,
    private val processMethod: java.lang.reflect.Method,
    private val closeMethod: java.lang.reflect.Method?,
    private val fromFilePathMethod: java.lang.reflect.Method,
    private val awaitMethod: java.lang.reflect.Method,
  ) {
    fun recognizeText(context: Context, uri: Uri): String? =
      runCatching {
        val inputImage = fromFilePathMethod.invoke(null, context, uri) ?: return null
        val task = processMethod.invoke(recognizer, inputImage) ?: return null
        val textResult =
          awaitMethod.invoke(null, task, OCR_TIMEOUT_MS, TimeUnit.MILLISECONDS) ?: return null
        val getText = textResult.javaClass.getMethod("getText")
        (getText.invoke(textResult) as? String)?.trim()?.takeIf { it.isNotEmpty() }
      }.getOrNull()

    fun close() {
      runCatching { closeMethod?.invoke(recognizer) }
    }

    companion object {
      fun tryCreate(): ReflectiveMlKitOcr? =
        runCatching {
          val textRecClass = Class.forName("com.google.mlkit.vision.text.TextRecognition")
          val optionsInterface =
            Class.forName("com.google.mlkit.vision.text.TextRecognizerOptionsInterface")
          val latinOptionsClass =
            Class.forName("com.google.mlkit.vision.text.latin.TextRecognizerOptions")
          val inputImageClass = Class.forName("com.google.mlkit.vision.common.InputImage")
          val tasksClass = Class.forName("com.google.android.gms.tasks.Tasks")
          val taskClass = Class.forName("com.google.android.gms.tasks.Task")

          val defaultOptions = latinOptionsClass.getField("DEFAULT_OPTIONS").get(null)
          val getClient = textRecClass.getMethod("getClient", optionsInterface)
          val recognizer = getClient.invoke(null, defaultOptions) ?: return null
          val processMethod = recognizer.javaClass.getMethod("process", inputImageClass)
          val closeMethod = runCatching { recognizer.javaClass.getMethod("close") }.getOrNull()
          val fromFilePathMethod =
            inputImageClass.getMethod("fromFilePath", Context::class.java, Uri::class.java)
          val awaitMethod =
            tasksClass.getMethod("await", taskClass, Long::class.javaPrimitiveType, TimeUnit::class.java)

          ReflectiveMlKitOcr(
            recognizer = recognizer,
            processMethod = processMethod,
            closeMethod = closeMethod,
            fromFilePathMethod = fromFilePathMethod,
            awaitMethod = awaitMethod,
          )
        }.getOrNull()
    }
  }
}
