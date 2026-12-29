package sh.falq.os

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.json.JSONObject

/**
 * Snapshot registry mapping compact integer node IDs to [AccessibilityNodeInfo] instances
 * for the most recently captured UI tree.
 */
class NodeRegistry {
  private val nodes = ConcurrentHashMap<Int, AccessibilityNodeInfo>()
  private val nextId = AtomicInteger(1)

  @Synchronized
  fun clear() {
    nodes.clear()
    nextId.set(1)
  }

  fun getNode(id: Int): AccessibilityNodeInfo? = nodes[id]

  fun firstScrollable(): AccessibilityNodeInfo? =
    nodes.values.firstOrNull { it.isScrollable && it.isVisibleToUser }

  @Synchronized
  fun captureTreeJson(root: AccessibilityNodeInfo?): String {
    clear()
    if (root == null) return "[]"
    val array = JSONArray()
    walk(root, array, 0)
    return array.toString()
  }

  private fun walk(node: AccessibilityNodeInfo, out: JSONArray, depth: Int) {
    if (depth > MAX_DEPTH || out.length() >= MAX_NODES) return

    val text = node.text?.toString()?.trim().orEmpty()
    val desc = node.contentDescription?.toString()?.trim().orEmpty()
    val clickable = node.isClickable
    val editable = node.isEditable
    val scrollable = node.isScrollable

    val include =
      node.isVisibleToUser &&
        (text.isNotEmpty() || desc.isNotEmpty() || clickable || editable || scrollable)

    if (include) {
      val id = nextId.getAndIncrement()
      nodes[id] = node

      val rect = Rect()
      node.getBoundsInScreen(rect)
      val bounds =
        JSONArray().apply {
          put(rect.left)
          put(rect.top)
          put(rect.right)
          put(rect.bottom)
        }

      val entry =
        JSONObject().apply {
          put("id", id)
          put("text", text.take(MAX_TEXT_LEN))
          put("desc", desc.take(MAX_TEXT_LEN))
          put("bounds", bounds)
          put("clickable", clickable)
          if (editable) put("editable", true)
          if (scrollable) put("scrollable", true)
        }
      out.put(entry)
    }

    val childCount = node.childCount
    for (i in 0 until childCount) {
      if (out.length() >= MAX_NODES) break
      val child = node.getChild(i) ?: continue
      walk(child, out, depth + 1)
    }
  }

  companion object {
    private const val MAX_DEPTH = 24
    private const val MAX_NODES = 250
    private const val MAX_TEXT_LEN = 240
  }
}
