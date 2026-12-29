package com.margelo.nitro.app.falqos

import android.view.Display
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.util.concurrent.Executors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import org.json.JSONObject
import sh.falq.os.FalqAccessibilityService
import sh.falq.os.FalqApkInstaller
import sh.falq.os.FalqContextSensors
import sh.falq.os.FalqNetworkMonitor
import sh.falq.os.FalqOsData
import sh.falq.os.FalqShortcutManager
import sh.falq.os.FalqTileService
import sh.falq.os.FalqVoiceInteractionService
import sh.falq.os.FalqVoiceInteractionSession
import sh.falq.os.LocalModeDb
import sh.falq.os.OverlayHost

/**
 * Nitro HybridObject exposing Android OS capabilities from `sh.falq.os.*`.
 */
class HybridFalqOS : HybridFalqOSSpec() {
  companion object : HybridFalqOSSpec.Companion {
    private val sqliteExecutor =
      Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "falq-mode-db").apply { isDaemon = true }
      }

    private val sqliteDispatcher = sqliteExecutor.asCoroutineDispatcher()

    override fun constructor(): HybridFalqOS = HybridFalqOS()
  }

  // Home Screen pinned mode shortcuts
  override fun canPinShortcuts(): Boolean =
    FalqShortcutManager.canPinShortcuts(AndroidHost.context)

  override fun pinModeShortcut(modeId: String, label: String, subtitle: String): Boolean =
    FalqShortcutManager.pinModeShortcut(AndroidHost.context, modeId, label, subtitle)

  // Floating edge-docked overlay capsule
  override fun canDrawOverlays(): Boolean = OverlayHost.canDrawOverlays(AndroidHost.context)

  override fun openOverlaySettings() {
    OverlayHost.openOverlaySettings(AndroidHost.context)
  }

  override fun showOverlay(modeId: String, label: String, expanded: Boolean): Boolean =
    OverlayHost.show(AndroidHost.context, modeId, label, expanded)

  override fun hideOverlay() {
    OverlayHost.hide()
  }

  override fun isOverlayVisible(): Boolean = OverlayHost.isVisible()

  override fun setOverlayExpanded(expanded: Boolean): Boolean =
    OverlayHost.setExpanded(AndroidHost.context, expanded)

  // Quick Settings tile
  override fun requestAddQuickSettingsTile(): Boolean =
    FalqTileService.requestAddTile(AndroidHost.context)

  // Default Digital Assistant / Voice Interaction
  override fun isDefaultAssistant(): Boolean =
    FalqVoiceInteractionService.isDefaultAssistant(AndroidHost.context)

  override fun openAssistantSettings() {
    FalqVoiceInteractionService.openAssistantSettings(AndroidHost.context)
  }

  override fun getLastAssistContextJson(): String =
    FalqVoiceInteractionSession.getLastAssistContextJson()

  // Accessibility UI tree, screen capture & actions
  override fun isAccessibilityEnabled(): Boolean = FalqAccessibilityService.isRunning()

  override fun openAccessibilitySettings() {
    FalqAccessibilityService.openAccessibilitySettings(AndroidHost.context)
  }

  override fun getAccessibilityTreeJson(): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqAccessibilityService.instance?.captureTreeJson() ?: "[]"
      }
    }

  override fun captureScreen(displayId: Double?): Promise<String> =
    Promise.async {
      val resolvedDisplayId =
        displayId?.takeIf { it.isFinite() }?.toInt() ?: Display.DEFAULT_DISPLAY
      val service = FalqAccessibilityService.instance
      if (service == null) {
        JSONObject()
          .apply {
            put("ok", false)
            put("reason", "accessibility_disabled")
            put("displayId", resolvedDisplayId)
          }
          .toString()
      } else {
        service.captureScreenJson(resolvedDisplayId)
      }
    }

  override fun performAction(actionJson: String): Boolean =
    FalqAccessibilityService.instance?.performAction(actionJson) ?: false

  override fun tapNode(nodeId: Double): Boolean =
    FalqAccessibilityService.instance?.tapNode(nodeId.toInt()) ?: false

  override fun scroll(direction: String): Boolean =
    FalqAccessibilityService.instance?.scroll(direction) ?: false

  override fun inputText(nodeId: Double, text: String): Boolean =
    FalqAccessibilityService.instance?.inputText(nodeId.toInt(), text) ?: false

  override fun globalAction(action: String): Boolean =
    FalqAccessibilityService.instance?.performGlobal(action) ?: false

  // Deep Android OS context sensors
  override fun readNotifications(limit: Double): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.readNotifications(AndroidHost.context, limit)
      }
    }

  override fun readSms(limit: Double): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.readSms(AndroidHost.context, limit)
      }
    }

  override fun readCallLogs(limit: Double): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.readCallLogs(AndroidHost.context, limit)
      }
    }

  override fun getClipboard(): String =
    FalqContextSensors.getClipboard(AndroidHost.context)

  override fun setClipboard(text: String): Boolean =
    FalqContextSensors.setClipboard(AndroidHost.context, text)

  override fun getLocation(): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.getLocation(AndroidHost.context)
      }
    }

  override fun queryRecentPhotos(limit: Double): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.queryRecentPhotos(AndroidHost.context, limit)
      }
    }

  override fun createAlarm(hour: Double, minute: Double, label: String): Boolean =
    FalqContextSensors.createAlarm(AndroidHost.context, hour, minute, label)

  override fun probeHealthConnect(): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqContextSensors.probeHealthConnect(AndroidHost.context)
      }
    }

  override fun probeAppFunctions(): String =
    FalqContextSensors.probeAppFunctions(AndroidHost.context)

  // Network connectivity & APK installation
  override fun getNetworkType(): String =
    FalqNetworkMonitor.getNetworkType(AndroidHost.context)

  override fun installApk(localPath: String): Boolean =
    FalqApkInstaller.installApk(AndroidHost.context, localPath)

  // OS data & biometrics
  override fun getGrantedCapabilitiesJson(): String =
    FalqOsData.getGrantedCapabilitiesJson(AndroidHost.context)

  override fun readClipboard(): String? = FalqOsData.readClipboard(AndroidHost.context)

  override fun writeClipboard(text: String): Boolean =
    FalqOsData.writeClipboard(AndroidHost.context, text)

  override fun listCalendarEventsJson(hoursAhead: Double): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqOsData.listCalendarEventsJson(AndroidHost.context, hoursAhead.toInt())
      }
    }

  override fun getRecentNotificationsJson(): Promise<String> =
    Promise.async {
      withContext(Dispatchers.IO) {
        FalqOsData.getRecentNotificationsJson(AndroidHost.context)
      }
    }

  override fun authenticateBiometric(title: String, subtitle: String): Promise<Boolean> =
    Promise.async {
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      FalqOsData.authenticateBiometric(activity, AndroidHost.context, title, subtitle)
    }

  // Isolated per-mode local SQLite (WAL)
  override fun queryModeDb(modeId: String, sql: String, paramsJson: String): Promise<String> =
    Promise.async {
      withContext(sqliteDispatcher) {
        LocalModeDb.queryModeDb(AndroidHost.context, modeId, sql, paramsJson)
      }
    }

  override fun execModeDb(modeId: String, sql: String, paramsJson: String): Promise<String> =
    Promise.async {
      withContext(sqliteDispatcher) {
        LocalModeDb.execModeDb(AndroidHost.context, modeId, sql, paramsJson)
      }
    }

  override fun closeModeDb(modeId: String) {
    sqliteExecutor.execute {
      LocalModeDb.closeModeDb(modeId)
    }
  }
}
