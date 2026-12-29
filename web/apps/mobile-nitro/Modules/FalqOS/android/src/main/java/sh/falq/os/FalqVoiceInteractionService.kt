package sh.falq.os

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService

/**
 * Optional Android Default Digital Assistant service.
 * When selected as the device assistant, power-button / corner-swipe wake triggers
 * [FalqVoiceInteractionSession] to capture screen assist structure and open Falq.
 */
class FalqVoiceInteractionService : VoiceInteractionService() {
  override fun onReady() {
    super.onReady()
  }

  companion object {
    fun isDefaultAssistant(context: Context): Boolean {
      val component = ComponentName(context, FalqVoiceInteractionService::class.java)
      return runCatching {
        isActiveService(context, component)
      }.getOrElse {
        val current = Settings.Secure.getString(context.contentResolver, "assistant")
        current == component.flattenToString() || current == component.flattenToShortString()
      }
    }

    fun openAssistantSettings(context: Context) {
      val intent =
        Intent(Settings.ACTION_VOICE_INPUT_SETTINGS).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      runCatching { context.startActivity(intent) }
    }
  }
}

/**
 * Session factory declared by `falq_voice_interaction.xml` (`android:sessionService`).
 */
class FalqVoiceInteractionSessionService : VoiceInteractionSessionService() {
  override fun onNewSession(args: Bundle?): VoiceInteractionSession =
    FalqVoiceInteractionSession(this)
}
