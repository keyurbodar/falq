package sh.falq.os

import android.app.PendingIntent
import android.app.StatusBarManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * Quick Settings tile toggling the floating Falq overlay capsule or launching Falq.
 */
class FalqTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    syncTileState()
  }

  override fun onClick() {
    super.onClick()
    if (OverlayHost.isVisible()) {
      OverlayHost.hide()
      syncTileState()
      return
    }

    if (OverlayHost.canDrawOverlays(this)) {
      OverlayHost.show(this, modeId = "default", label = "Falq", expanded = false)
      syncTileState()
      return
    }

    // No overlay permission yet: launch Falq directly and collapse the shade.
    val launchIntent =
      Intent(Intent.ACTION_VIEW, Uri.parse("falq://mode/default")).apply {
        setPackage(packageName)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val pending =
        PendingIntent.getActivity(
          this,
          0,
          launchIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
      runCatching { startActivityAndCollapse(pending) }
    } else {
      @Suppress("DEPRECATION")
      runCatching { startActivityAndCollapse(launchIntent) }
    }
  }

  private fun syncTileState() {
    val tile = qsTile ?: return
    val active = OverlayHost.isVisible()
    tile.state = if (active) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      tile.subtitle = if (active) "Overlay active" else "Tap to launch"
    }
    tile.updateTile()
  }

  companion object {
    fun requestAddTile(context: Context): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false
      val statusBarManager =
        context.getSystemService(StatusBarManager::class.java) ?: return false
      val component = ComponentName(context, FalqTileService::class.java)
      val iconRes = context.applicationInfo.icon
      val icon =
        if (iconRes != 0) {
          Icon.createWithResource(context, iconRes)
        } else {
          Icon.createWithResource(context, android.R.drawable.ic_menu_compass)
        }
      return runCatching {
        statusBarManager.requestAddTileService(
          component,
          "Falq",
          icon,
          context.mainExecutor,
          {},
        )
        true
      }.getOrDefault(false)
    }
  }
}
