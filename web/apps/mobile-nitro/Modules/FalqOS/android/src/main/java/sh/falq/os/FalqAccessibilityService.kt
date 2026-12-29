package sh.falq.os

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/**
 * Accessibility service exposing a compact UI node tree (`{ id, text, desc, bounds, clickable }`),
 * screen capture (future-ready for `VirtualDisplay` via `displayId`),
 * and structured user-authorized actions (`tapNode`, `scroll`, `inputText`, `globalAction`, `performAction`).
 */
class FalqAccessibilityService : AccessibilityService() {
  private val registry = NodeRegistry()
  private val screenshotExecutor =
    Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "falq-a11y-screenshot").apply { isDaemon = true }
    }

  override fun onServiceConnected() {
    super.onServiceConnected()
    instance = this
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    // Tree snapshots are captured on demand via [captureTreeJson] to keep overhead near zero.
  }

  override fun onInterrupt() {
    registry.clear()
  }

  override fun onUnbind(intent: Intent?): Boolean {
    registry.clear()
    if (instance === this) {
      instance = null
    }
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    registry.clear()
    screenshotExecutor.shutdownNow()
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  fun captureTreeJson(displayId: Int = Display.DEFAULT_DISPLAY): String {
    val root =
      if (displayId == Display.DEFAULT_DISPLAY) {
        rootInActiveWindow
      } else {
        findRootForDisplay(displayId) ?: rootInActiveWindow
      }
    return registry.captureTreeJson(root)
  }

  suspend fun captureScreenJson(displayId: Int = Display.DEFAULT_DISPLAY): String {
    val targetDisplayId = if (displayId >= 0) displayId else Display.DEFAULT_DISPLAY
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      return JSONObject()
        .apply {
          put("ok", false)
          put("reason", "unsupported_api_level")
          put("minApi", Build.VERSION_CODES.R)
          put("apiLevel", Build.VERSION.SDK_INT)
          put("displayId", targetDisplayId)
        }
        .toString()
    }

    val result =
      withTimeoutOrNull(SCREENSHOT_TIMEOUT_MS) {
        suspendCancellableCoroutine<String> { cont ->
          try {
            takeScreenshot(
              targetDisplayId,
              screenshotExecutor,
              object : TakeScreenshotCallback {
                override fun onSuccess(screenshot: ScreenshotResult) {
                  val payload =
                    runCatching { encodeScreenshot(screenshot, targetDisplayId) }
                      .getOrElse { err ->
                        JSONObject()
                          .apply {
                            put("ok", false)
                            put("reason", "encode_failed")
                            put("detail", err.message.orEmpty())
                            put("displayId", targetDisplayId)
                          }
                          .toString()
                      }
                  if (cont.isActive) cont.resume(payload)
                }

                override fun onFailure(errorCode: Int) {
                  val payload =
                    JSONObject()
                      .apply {
                        put("ok", false)
                        put("reason", screenshotErrorReason(errorCode))
                        put("errorCode", errorCode)
                        put("displayId", targetDisplayId)
                      }
                      .toString()
                  if (cont.isActive) cont.resume(payload)
                }
              },
            )
          } catch (err: Throwable) {
            val payload =
              JSONObject()
                .apply {
                  put("ok", false)
                  put("reason", "error")
                  put("detail", err.message.orEmpty())
                  put("displayId", targetDisplayId)
                }
                .toString()
            if (cont.isActive) cont.resume(payload)
          }
        }
      }

    return result
      ?: JSONObject()
        .apply {
          put("ok", false)
          put("reason", "timeout")
          put("displayId", targetDisplayId)
        }
        .toString()
  }

  fun performAction(actionJson: String): Boolean {
    val payload = runCatching { JSONObject(actionJson) }.getOrNull() ?: return false
    val type =
      payload
        .optString("type", "")
        .ifBlank { payload.optString("action", "") }
        .trim()
        .lowercase()
    if (type.isEmpty()) return false

    return when (type) {
      "tap", "click" -> {
        if (payload.has("nodeId")) {
          tapNode(payload.optInt("nodeId", -1))
        } else if (payload.has("x") && payload.has("y")) {
          dispatchTapGesture(
            payload.optDouble("x").toFloat(),
            payload.optDouble("y").toFloat(),
            durationMs = payload.optLong("durationMs", 60L).coerceIn(20L, 500L),
          )
        } else {
          false
        }
      }

      "long_press", "longpress" -> {
        if (payload.has("nodeId")) {
          longClickNode(payload.optInt("nodeId", -1))
        } else if (payload.has("x") && payload.has("y")) {
          dispatchTapGesture(
            payload.optDouble("x").toFloat(),
            payload.optDouble("y").toFloat(),
            durationMs = payload.optLong("durationMs", 650L).coerceIn(300L, 2_000L),
          )
        } else {
          false
        }
      }

      "swipe" -> {
        if (payload.has("startX") && payload.has("startY") &&
          payload.has("endX") && payload.has("endY")
        ) {
          dispatchSwipeGesture(
            startX = payload.optDouble("startX").toFloat(),
            startY = payload.optDouble("startY").toFloat(),
            endX = payload.optDouble("endX").toFloat(),
            endY = payload.optDouble("endY").toFloat(),
            durationMs = payload.optLong("durationMs", 300L).coerceIn(50L, 2_000L),
          )
        } else {
          false
        }
      }

      "scroll" -> scroll(payload.optString("direction", "down"))

      "input_text", "inputtext", "type", "set_text" -> {
        if (!payload.has("nodeId")) return false
        inputText(payload.optInt("nodeId", -1), payload.optString("text", ""))
      }

      "focus" -> {
        val node = registry.getNode(payload.optInt("nodeId", -1)) ?: return false
        node.refresh()
        node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
      }

      "global", "global_action", "globalaction" -> {
        val name =
          payload
            .optString("name", "")
            .ifBlank { payload.optString("globalAction", "") }
            .ifBlank { payload.optString("value", "") }
        performGlobal(name)
      }

      "back", "home", "recents", "notifications", "quick_settings", "power_dialog" ->
        performGlobal(type)

      else -> false
    }
  }

  fun tapNode(nodeId: Int): Boolean {
    val node = registry.getNode(nodeId) ?: return false
    node.refresh()
    var target: AccessibilityNodeInfo? = node
    var hops = 0
    while (target != null && hops < 6) {
      if (target.isClickable) {
        return target.performAction(AccessibilityNodeInfo.ACTION_CLICK)
      }
      target = target.parent
      hops += 1
    }
    return node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
  }

  fun longClickNode(nodeId: Int): Boolean {
    val node = registry.getNode(nodeId) ?: return false
    node.refresh()
    var target: AccessibilityNodeInfo? = node
    var hops = 0
    while (target != null && hops < 6) {
      if (target.isLongClickable) {
        return target.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
      }
      target = target.parent
      hops += 1
    }
    return node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
  }

  fun scroll(direction: String): Boolean {
    val scrollable =
      registry.firstScrollable()
        ?: findScrollable(rootInActiveWindow, 0)
        ?: return false
    scrollable.refresh()
    return when (direction.trim().lowercase()) {
      "down", "forward" ->
        scrollable.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id) ||
          scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)

      "up", "backward" ->
        scrollable.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id) ||
          scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)

      "right" ->
        scrollable.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id) ||
          scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)

      "left" ->
        scrollable.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id) ||
          scrollable.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)

      else -> false
    }
  }

  fun inputText(nodeId: Int, text: String): Boolean {
    val node = registry.getNode(nodeId) ?: return false
    node.refresh()
    node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
    val args =
      Bundle().apply {
        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
      }
    return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
  }

  fun performGlobal(action: String): Boolean {
    val code =
      when (action.trim().lowercase()) {
        "back" -> GLOBAL_ACTION_BACK
        "home" -> GLOBAL_ACTION_HOME
        "recents" -> GLOBAL_ACTION_RECENTS
        "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
        "quick_settings" -> GLOBAL_ACTION_QUICK_SETTINGS
        "power_dialog" -> GLOBAL_ACTION_POWER_DIALOG
        else -> return false
      }
    return performGlobalAction(code)
  }

  private fun dispatchTapGesture(x: Float, y: Float, durationMs: Long): Boolean {
    if (!x.isFinite() || !y.isFinite() || x < 0f || y < 0f) return false
    val path = Path().apply { moveTo(x, y) }
    val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    return runCatching { dispatchGesture(gesture, null, null) }.getOrDefault(false)
  }

  private fun dispatchSwipeGesture(
    startX: Float,
    startY: Float,
    endX: Float,
    endY: Float,
    durationMs: Long,
  ): Boolean {
    if (!startX.isFinite() || !startY.isFinite() || !endX.isFinite() || !endY.isFinite()) {
      return false
    }
    if (startX < 0f || startY < 0f || endX < 0f || endY < 0f) return false
    val path =
      Path().apply {
        moveTo(startX, startY)
        lineTo(endX, endY)
      }
    val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs)
    val gesture = GestureDescription.Builder().addStroke(stroke).build()
    return runCatching { dispatchGesture(gesture, null, null) }.getOrDefault(false)
  }

  private fun findRootForDisplay(displayId: Int): AccessibilityNodeInfo? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val matching =
      runCatching {
        windowsOnAllDisplays?.get(displayId)?.firstOrNull { it.isActive }?.root
          ?: windowsOnAllDisplays?.get(displayId)?.firstOrNull()?.root
      }.getOrNull()
    return matching
  }

  private fun encodeScreenshot(screenshot: ScreenshotResult, displayId: Int): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      return JSONObject()
        .apply {
          put("ok", false)
          put("reason", "unsupported_api_level")
          put("displayId", displayId)
        }
        .toString()
    }
    val buffer = screenshot.hardwareBuffer
    val colorSpace = screenshot.colorSpace
    var hwBitmap: Bitmap? = null
    var softwareBitmap: Bitmap? = null
    try {
      hwBitmap = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
      if (hwBitmap == null) {
        return JSONObject()
          .apply {
            put("ok", false)
            put("reason", "wrap_buffer_failed")
            put("displayId", displayId)
          }
          .toString()
      }
      softwareBitmap = hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
      val width = softwareBitmap.width
      val height = softwareBitmap.height
      val stream = ByteArrayOutputStream()
      softwareBitmap.compress(Bitmap.CompressFormat.JPEG, SCREENSHOT_JPEG_QUALITY, stream)
      val encoded = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
      return JSONObject()
        .apply {
          put("ok", true)
          put("displayId", displayId)
          put("width", width)
          put("height", height)
          put("mimeType", "image/jpeg")
          put("base64", encoded)
        }
        .toString()
    } finally {
      runCatching { softwareBitmap?.recycle() }
      runCatching { hwBitmap?.recycle() }
      runCatching { buffer.close() }
    }
  }

  private fun screenshotErrorReason(errorCode: Int): String =
    when (errorCode) {
      ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR -> "internal_error"
      ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS -> "no_accessibility_access"
      ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> "interval_too_short"
      ERROR_TAKE_SCREENSHOT_INVALID_DISPLAY -> "invalid_display"
      ERROR_TAKE_SCREENSHOT_INVALID_WINDOW -> "invalid_window"
      else -> "screenshot_failed"
    }

  private fun findScrollable(node: AccessibilityNodeInfo?, depth: Int): AccessibilityNodeInfo? {
    if (node == null || depth > 20) return null
    if (node.isScrollable && node.isVisibleToUser) return node
    for (i in 0 until node.childCount) {
      val found = findScrollable(node.getChild(i), depth + 1)
      if (found != null) return found
    }
    return null
  }

  companion object {
    private const val SCREENSHOT_TIMEOUT_MS = 10_000L
    private const val SCREENSHOT_JPEG_QUALITY = 80

    @Volatile
    var instance: FalqAccessibilityService? = null
      private set

    fun isRunning(): Boolean = instance != null

    fun openAccessibilitySettings(context: Context) {
      val intent =
        Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      runCatching { context.startActivity(intent) }
    }
  }
}
