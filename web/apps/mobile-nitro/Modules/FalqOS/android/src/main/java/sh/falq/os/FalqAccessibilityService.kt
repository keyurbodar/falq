package sh.falq.os

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Accessibility service exposing a compact UI node tree (`{ id, text, desc, bounds, clickable }`)
 * and structured user-authorized actions (`tapNode`, `scroll`, `inputText`, `globalAction`).
 */
class FalqAccessibilityService : AccessibilityService() {
  private val registry = NodeRegistry()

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
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  fun captureTreeJson(): String = registry.captureTreeJson(rootInActiveWindow)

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
