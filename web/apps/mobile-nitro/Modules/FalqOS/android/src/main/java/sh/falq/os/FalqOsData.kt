package sh.falq.os

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricPrompt as PlatformBiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.provider.CalendarContract
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject

/**
 * Permission-checked Android OS data readers and BiometricPrompt authentication.
 */
object FalqOsData {
  private val mainHandler = Handler(Looper.getMainLooper())

  fun getGrantedCapabilitiesJson(context: Context): String {
    val calendarRead =
      ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) ==
        PackageManager.PERMISSION_GRANTED
    val notifications =
      runCatching { NotificationManagerCompat.from(context).areNotificationsEnabled() }
        .getOrDefault(false)
    val notificationListener =
      runCatching {
        NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)
      }.getOrDefault(false)
    val biometric =
      runCatching {
        val status =
          BiometricManager.from(context)
            .canAuthenticate(
              BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            )
        status == BiometricManager.BIOMETRIC_SUCCESS
      }.getOrDefault(false)

    return JSONObject()
      .apply {
        put("overlay", OverlayHost.canDrawOverlays(context))
        put("accessibility", FalqAccessibilityService.isRunning())
        put("calendarRead", calendarRead)
        put("notifications", notifications)
        put("notificationListener", notificationListener)
        put("biometric", biometric)
        put("pinShortcut", FalqShortcutManager.canPinShortcuts(context))
        put("defaultAssistant", FalqVoiceInteractionService.isDefaultAssistant(context))
      }
      .toString()
  }

  fun readClipboard(context: Context): String? =
    runCatching {
      val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      val clip = manager?.primaryClip
      if (clip != null && clip.itemCount > 0) {
        clip.getItemAt(0).coerceToText(context)?.toString()
      } else {
        null
      }
    }.getOrNull()

  fun writeClipboard(context: Context, text: String): Boolean =
    runCatching {
      val manager =
        context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          ?: return false
      manager.setPrimaryClip(ClipData.newPlainText("Falq", text))
      true
    }.getOrDefault(false)

  fun listCalendarEventsJson(context: Context, hoursAhead: Int): String {
    if (
      ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) !=
        PackageManager.PERMISSION_GRANTED
    ) {
      return "[]"
    }

    val clampedHours = hoursAhead.coerceIn(1, 24 * 30)
    val nowMs = System.currentTimeMillis()
    val endMs = nowMs + TimeUnit.HOURS.toMillis(clampedHours.toLong())

    val builder = CalendarContract.Instances.CONTENT_URI.buildUpon()
    ContentUris.appendId(builder, nowMs)
    ContentUris.appendId(builder, endMs)

    val projection =
      arrayOf(
        CalendarContract.Instances.EVENT_ID,
        CalendarContract.Instances.TITLE,
        CalendarContract.Instances.BEGIN,
        CalendarContract.Instances.END,
        CalendarContract.Instances.EVENT_LOCATION,
        CalendarContract.Instances.ALL_DAY,
      )

    val out = JSONArray()
    runCatching {
      context.contentResolver
        .query(
          builder.build(),
          projection,
          null,
          null,
          "${CalendarContract.Instances.BEGIN} ASC",
        )
        ?.use { cursor ->
          var count = 0
          while (cursor.moveToNext() && count < MAX_CALENDAR_EVENTS) {
            val event =
              JSONObject().apply {
                put("id", cursor.getLong(0))
                put("title", cursor.getString(1).orEmpty())
                put("startMs", cursor.getLong(2))
                put("endMs", cursor.getLong(3))
                put("location", cursor.getString(4).orEmpty())
                put("allDay", cursor.getInt(5) != 0)
              }
            out.put(event)
            count += 1
          }
        }
    }
    return out.toString()
  }

  fun getRecentNotificationsJson(context: Context): String {
    val manager =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        ?: return "[]"
    val out = JSONArray()
    runCatching {
      val active = manager.activeNotifications.sortedByDescending { it.postTime }
      for (sbn in active.take(MAX_NOTIFICATIONS)) {
        val extras = sbn.notification?.extras
        val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        out.put(
          JSONObject().apply {
            put("id", sbn.id)
            put("pkg", sbn.packageName.orEmpty())
            put("title", title)
            put("text", text)
            put("postTime", sbn.postTime)
          },
        )
      }
    }
    return out.toString()
  }

  suspend fun authenticateBiometric(
    activity: Activity?,
    context: Context,
    title: String,
    subtitle: String,
  ): Boolean =
    suspendCancellableCoroutine { cont ->
      val promptTitle = title.trim().ifEmpty { "Authenticate" }
      val promptSubtitle = subtitle.trim()

      fun finish(result: Boolean) {
        if (cont.isActive) cont.resume(result)
      }

      if (activity is FragmentActivity) {
        mainHandler.post {
          runCatching {
            val executor = ContextCompat.getMainExecutor(activity)
            val callback =
              object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                  finish(true)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                  finish(false)
                }
              }
            val prompt = BiometricPrompt(activity, executor, callback)
            val infoBuilder =
              BiometricPrompt.PromptInfo.Builder()
                .setTitle(promptTitle)
                .setAllowedAuthenticators(
                  BiometricManager.Authenticators.BIOMETRIC_WEAK or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL,
                )
            if (promptSubtitle.isNotEmpty()) {
              infoBuilder.setSubtitle(promptSubtitle)
            }
            cont.invokeOnCancellation { mainHandler.post { runCatching { prompt.cancelAuthentication() } } }
            prompt.authenticate(infoBuilder.build())
          }.onFailure { finish(false) }
        }
        return@suspendCancellableCoroutine
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        mainHandler.post {
          runCatching {
            val hostContext = activity ?: context
            val signal = CancellationSignal()
            cont.invokeOnCancellation { signal.cancel() }
            val builder = PlatformBiometricPrompt.Builder(hostContext).setTitle(promptTitle)
            if (promptSubtitle.isNotEmpty()) {
              builder.setSubtitle(promptSubtitle)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
              builder.setAllowedAuthenticators(
                android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_WEAK or
                  android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL,
              )
            } else {
              builder.setNegativeButton("Cancel", hostContext.mainExecutor) { _, _ -> finish(false) }
            }
            builder.build().authenticate(
              signal,
              hostContext.mainExecutor,
              object : PlatformBiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(
                  result: PlatformBiometricPrompt.AuthenticationResult?,
                ) {
                  finish(true)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
                  finish(false)
                }
              },
            )
          }.onFailure { finish(false) }
        }
        return@suspendCancellableCoroutine
      }

      finish(false)
    }

  private const val MAX_CALENDAR_EVENTS = 100
  private const val MAX_NOTIFICATIONS = 50
}
