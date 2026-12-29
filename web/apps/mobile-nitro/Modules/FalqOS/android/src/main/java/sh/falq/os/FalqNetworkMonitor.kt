package sh.falq.os

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Connectivity monitor backed by [ConnectivityManager.NetworkCallback], exposing
 * `"wifi" | "cellular" | "ethernet" | "offline"` cleanly without throwing when
 * `ACCESS_NETWORK_STATE` is unavailable.
 */
object FalqNetworkMonitor {
  const val TYPE_WIFI = "wifi"
  const val TYPE_CELLULAR = "cellular"
  const val TYPE_ETHERNET = "ethernet"
  const val TYPE_OFFLINE = "offline"

  private val registered = AtomicBoolean(false)

  @Volatile
  private var connectivityManager: ConnectivityManager? = null

  @Volatile
  private var cachedType: String = TYPE_OFFLINE

  private val networkCallback =
    object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val cm = connectivityManager ?: return
        val caps = runCatching { cm.getNetworkCapabilities(network) }.getOrNull()
        cachedType = classify(caps)
      }

      override fun onCapabilitiesChanged(
        network: Network,
        networkCapabilities: NetworkCapabilities,
      ) {
        cachedType = classify(networkCapabilities)
      }

      override fun onLost(network: Network) {
        val cm = connectivityManager
        val activeCaps =
          if (cm != null) {
            runCatching { cm.getNetworkCapabilities(cm.activeNetwork) }.getOrNull()
          } else {
            null
          }
        cachedType = classify(activeCaps)
      }

      override fun onUnavailable() {
        cachedType = TYPE_OFFLINE
      }
    }

  @SuppressLint("MissingPermission")
  fun start(context: Context) {
    if (!hasNetworkStatePermission(context)) {
      cachedType = TYPE_OFFLINE
      return
    }
    val appCtx = context.applicationContext
    val cm = appCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    connectivityManager = cm
    cachedType = queryActiveType(cm)

    if (registered.compareAndSet(false, true)) {
      val ok =
        runCatching {
          cm.registerDefaultNetworkCallback(networkCallback)
          true
        }.getOrDefault(false)
      if (!ok) {
        registered.set(false)
      }
    }
  }

  fun stop() {
    if (registered.compareAndSet(true, false)) {
      val cm = connectivityManager
      if (cm != null) {
        runCatching { cm.unregisterNetworkCallback(networkCallback) }
      }
    }
  }

  @SuppressLint("MissingPermission")
  fun getNetworkType(context: Context): String {
    if (!hasNetworkStatePermission(context)) {
      cachedType = TYPE_OFFLINE
      return TYPE_OFFLINE
    }
    if (!registered.get()) {
      start(context)
    }
    val cm =
      connectivityManager
        ?: (context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
          as? ConnectivityManager)
        ?: return cachedType
    val current = queryActiveType(cm)
    cachedType = current
    return current
  }

  private fun hasNetworkStatePermission(context: Context): Boolean =
    runCatching {
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_NETWORK_STATE) ==
        PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)

  @SuppressLint("MissingPermission")
  private fun queryActiveType(cm: ConnectivityManager): String {
    val active = runCatching { cm.activeNetwork }.getOrNull() ?: return TYPE_OFFLINE
    val caps = runCatching { cm.getNetworkCapabilities(active) }.getOrNull()
    return classify(caps)
  }

  private fun classify(caps: NetworkCapabilities?): String {
    if (caps == null) return TYPE_OFFLINE
    if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
      return TYPE_OFFLINE
    }
    return when {
      caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> TYPE_ETHERNET
      caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> TYPE_WIFI
      caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> TYPE_CELLULAR
      else -> TYPE_OFFLINE
    }
  }
}
