package sh.falq.os

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File

/**
 * Launches Android's system PackageInstaller for a local APK file via `FileProvider`.
 */
object FalqApkInstaller {
  private const val APK_MIME_TYPE = "application/vnd.android.package-archive"

  fun installApk(context: Context, localPath: String): Boolean {
    val trimmed = localPath.trim()
    if (trimmed.isEmpty()) return false

    val rawFile = File(trimmed)
    val file = if (rawFile.isAbsolute) rawFile else File(context.cacheDir, trimmed)
    if (!file.exists() || !file.isFile || !file.canRead()) return false

    return runCatching {
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
      val intent =
        Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, APK_MIME_TYPE)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      context.startActivity(intent)
      true
    }.getOrDefault(false)
  }
}
