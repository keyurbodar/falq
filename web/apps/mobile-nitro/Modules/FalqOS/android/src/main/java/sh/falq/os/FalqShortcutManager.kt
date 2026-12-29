package sh.falq.os

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

/**
 * Pins Falq Modes (`falq://mode/<id>`) to the Android Home Screen in 1 tap.
 */
object FalqShortcutManager {
  fun canPinShortcuts(context: Context): Boolean =
    runCatching { ShortcutManagerCompat.isRequestPinShortcutSupported(context) }.getOrDefault(false)

  fun pinModeShortcut(
    context: Context,
    modeId: String,
    label: String,
    subtitle: String = "",
  ): Boolean {
    val cleanId = modeId.trim()
    if (cleanId.isEmpty() || !canPinShortcuts(context)) return false

    val shortLabel = label.trim().ifEmpty { cleanId }
    val longLabel = subtitle.trim().ifEmpty { shortLabel }
    val deepLink = Uri.parse("falq://mode/${Uri.encode(cleanId)}")

    val launchIntent =
      Intent(Intent.ACTION_VIEW, deepLink).apply {
        setPackage(context.packageName)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }

    val builder =
      ShortcutInfoCompat.Builder(context, "falq_mode_$cleanId")
        .setShortLabel(shortLabel)
        .setLongLabel(longLabel)
        .setIntent(launchIntent)

    val appIconRes = context.applicationInfo.icon
    if (appIconRes != 0) {
      runCatching { IconCompat.createWithResource(context, appIconRes) }
        .getOrNull()
        ?.let { builder.setIcon(it) }
    }

    return runCatching {
      ShortcutManagerCompat.requestPinShortcut(context, builder.build(), null)
    }.getOrDefault(false)
  }
}
