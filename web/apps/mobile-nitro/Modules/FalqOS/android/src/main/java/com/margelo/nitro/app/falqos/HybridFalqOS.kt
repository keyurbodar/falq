package com.margelo.nitro.app.falqos

import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import sh.falq.os.FalqAccessibilityService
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

  // Accessibility UI tree & actions
  override fun isAccessibilityEnabled(): Boolean = FalqAccessibilityService.isRunning()

  override fun openAccessibilitySettings() {
    FalqAccessibilityService.openAccessibilitySettings(AndroidHost.context)
  }

  override fun getAccessibilityTreeJson(): String =
    FalqAccessibilityService.instance?.captureTreeJson() ?: "[]"

  override fun tapNode(nodeId: Double): Boolean =
    FalqAccessibilityService.instance?.tapNode(nodeId.toInt()) ?: false

  override fun scroll(direction: String): Boolean =
    FalqAccessibilityService.instance?.scroll(direction) ?: false

  override fun inputText(nodeId: Double, text: String): Boolean =
    FalqAccessibilityService.instance?.inputText(nodeId.toInt(), text) ?: false

  override fun globalAction(action: String): Boolean =
    FalqAccessibilityService.instance?.performGlobal(action) ?: false

  // OS data & biometrics
  override fun getGrantedCapabilitiesJson(): String =
    FalqOsData.getGrantedCapabilitiesJson(AndroidHost.context)

  override fun readClipboard(): String? = FalqOsData.readClipboard(AndroidHost.context)

  override fun writeClipboard(text: String): Boolean =
    FalqOsData.writeClipboard(AndroidHost.context, text)

  override fun listCalendarEventsJson(hoursAhead: Double): String =
    FalqOsData.listCalendarEventsJson(AndroidHost.context, hoursAhead.toInt())

  override fun getRecentNotificationsJson(): String =
    FalqOsData.getRecentNotificationsJson(AndroidHost.context)

  override fun authenticateBiometric(title: String, subtitle: String): Promise<Boolean> =
    Promise.async {
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      FalqOsData.authenticateBiometric(activity, AndroidHost.context, title, subtitle)
    }

  // Isolated per-mode local SQLite (WAL)
  override fun queryModeDb(modeId: String, sql: String, paramsJson: String): String =
    LocalModeDb.queryModeDb(AndroidHost.context, modeId, sql, paramsJson)

  override fun execModeDb(modeId: String, sql: String, paramsJson: String): String =
    LocalModeDb.execModeDb(AndroidHost.context, modeId, sql, paramsJson)

  override fun closeModeDb(modeId: String) {
    LocalModeDb.closeModeDb(modeId)
  }
}
