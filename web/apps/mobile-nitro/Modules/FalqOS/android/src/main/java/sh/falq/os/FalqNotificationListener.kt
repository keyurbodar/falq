package sh.falq.os

import android.app.Notification
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Notification listener service maintaining a thread-safe bounded ring buffer
 * of the last 50 posted notifications, with OTP extraction for verification messages.
 */
class FalqNotificationListener : NotificationListenerService() {
  override fun onListenerConnected() {
    super.onListenerConnected()
    instance = this
    connected = true
    seedFromActiveNotifications()
  }

  override fun onListenerDisconnected() {
    connected = false
    if (instance === this) {
      instance = null
    }
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    connected = false
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification?) {
    if (sbn == null) return
    val record = recordFrom(sbn) ?: return
    pushRecord(record)
  }

  private fun seedFromActiveNotifications() {
    val active = runCatching { activeNotifications }.getOrNull() ?: return
    val sorted = active.sortedBy { it.postTime }
    for (sbn in sorted.takeLast(MAX_BUFFER_SIZE)) {
      val record = recordFrom(sbn) ?: continue
      pushRecord(record)
    }
  }

  data class NotificationRecord(
    val id: String,
    val packageName: String,
    val title: String,
    val text: String,
    val timestampMs: Long,
    val otp: String?,
  ) {
    fun toJson(): JSONObject =
      JSONObject().apply {
        put("id", id)
        put("packageName", packageName)
        put("title", title)
        put("text", text)
        put("timestampMs", timestampMs)
        put("otp", otp ?: JSONObject.NULL)
      }
  }

  companion object {
    const val MAX_BUFFER_SIZE = 50
    private const val MAX_TEXT_LEN = 1024

    private val OTP_KEYWORD_REGEX =
      Regex("\\b(?:code|otp|verif(?:y|ication)|pin|passcode|2fa)\\b", RegexOption.IGNORE_CASE)
    private val OTP_DIGITS_REGEX = Regex("\\b\\d{4,8}\\b")

    private val lock = Any()
    private val ringBuffer = ArrayDeque<NotificationRecord>(MAX_BUFFER_SIZE)

    @Volatile
    var instance: FalqNotificationListener? = null
      private set

    @Volatile
    var connected: Boolean = false
      private set

    fun isEnabled(context: Context): Boolean =
      runCatching {
        NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)
      }.getOrDefault(false)

    fun extractOtp(content: String): String? {
      if (content.isBlank()) return null
      if (!OTP_KEYWORD_REGEX.containsMatchIn(content)) return null
      return OTP_DIGITS_REGEX.find(content)?.value
    }

    fun pushRecord(record: NotificationRecord) {
      synchronized(lock) {
        val existingIdx =
          ringBuffer.indexOfLast {
            it.id == record.id && it.timestampMs == record.timestampMs
          }
        if (existingIdx >= 0) {
          ringBuffer[existingIdx] = record
          return
        }
        while (ringBuffer.size >= MAX_BUFFER_SIZE) {
          ringBuffer.removeFirst()
        }
        ringBuffer.addLast(record)
      }
    }

    fun snapshot(limit: Int = MAX_BUFFER_SIZE): List<NotificationRecord> {
      val clamped = limit.coerceIn(1, MAX_BUFFER_SIZE)
      synchronized(lock) {
        if (ringBuffer.isEmpty()) {
          instance?.let { service ->
            runCatching { service.activeNotifications }
              .getOrNull()
              ?.sortedBy { it.postTime }
              ?.takeLast(MAX_BUFFER_SIZE)
              ?.forEach { sbn ->
                recordFrom(sbn)?.let { rec ->
                  while (ringBuffer.size >= MAX_BUFFER_SIZE) {
                    ringBuffer.removeFirst()
                  }
                  ringBuffer.addLast(rec)
                }
              }
          }
        }
        if (ringBuffer.isEmpty()) return emptyList()
        val result = ArrayList<NotificationRecord>(minOf(clamped, ringBuffer.size))
        for (i in ringBuffer.size - 1 downTo 0) {
          result.add(ringBuffer[i])
          if (result.size >= clamped) break
        }
        return result
      }
    }

    fun toJsonArray(records: List<NotificationRecord>): JSONArray =
      JSONArray().apply {
        for (record in records) {
          put(record.toJson())
        }
      }

    fun clearBuffer() {
      synchronized(lock) {
        ringBuffer.clear()
      }
    }

    private fun recordFrom(sbn: StatusBarNotification): NotificationRecord? {
      val notification = sbn.notification ?: return null
      val extras = notification.extras
      val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
      val bigText = extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
      val shortText = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
      val subText = extras?.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim().orEmpty()
      val text =
        bigText
          .ifEmpty { shortText }
          .ifEmpty { subText }
          .ifEmpty { notification.tickerText?.toString()?.trim().orEmpty() }
          .take(MAX_TEXT_LEN)

      val pkg = sbn.packageName.orEmpty()
      val id = sbn.key?.takeIf { it.isNotBlank() } ?: "${pkg}:${sbn.id}"
      val timestampMs = if (sbn.postTime > 0L) sbn.postTime else System.currentTimeMillis()
      val otp = extractOtp("$title\n$text")

      return NotificationRecord(
        id = id,
        packageName = pkg,
        title = title.take(MAX_TEXT_LEN),
        text = text,
        timestampMs = timestampMs,
        otp = otp,
      )
    }
  }
}
