package sh.falq.os

import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.util.Base64
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONArray
import org.json.JSONObject

/**
 * On-device isolated per-mode SQLite databases stored at `<filesDir>/modes/<sanitized_id>.db`
 * with WAL mode enabled.
 */
object LocalModeDb {
  private val openDbs = ConcurrentHashMap<String, SQLiteDatabase>()
  private val locks = ConcurrentHashMap<String, Any>()

  fun queryModeDb(
    context: Context,
    modeId: String,
    sql: String,
    paramsJson: String,
  ): String {
    val sanitized = sanitizeModeId(modeId)
    val lock = locks.computeIfAbsent(sanitized) { Any() }
    val args = parseStringArgs(paramsJson)

    synchronized(lock) {
      val db = getOrOpen(context, sanitized)
      val rows = JSONArray()
      db.rawQuery(sql, args).use { cursor ->
        val columnCount = cursor.columnCount
        val columnNames = Array(columnCount) { idx -> cursor.getColumnName(idx) }
        while (cursor.moveToNext()) {
          val row = JSONObject()
          for (i in 0 until columnCount) {
            val name = columnNames[i]
            when (cursor.getType(i)) {
              Cursor.FIELD_TYPE_NULL -> row.put(name, JSONObject.NULL)
              Cursor.FIELD_TYPE_INTEGER -> row.put(name, cursor.getLong(i))
              Cursor.FIELD_TYPE_FLOAT -> row.put(name, cursor.getDouble(i))
              Cursor.FIELD_TYPE_STRING -> row.put(name, cursor.getString(i))
              Cursor.FIELD_TYPE_BLOB ->
                row.put(name, Base64.encodeToString(cursor.getBlob(i), Base64.NO_WRAP))
            }
          }
          rows.put(row)
        }
      }
      return rows.toString()
    }
  }

  fun execModeDb(
    context: Context,
    modeId: String,
    sql: String,
    paramsJson: String,
  ): String {
    val sanitized = sanitizeModeId(modeId)
    val lock = locks.computeIfAbsent(sanitized) { Any() }
    val params = parseRawArgs(paramsJson)
    val trimmed = sql.trimStart()

    synchronized(lock) {
      val db = getOrOpen(context, sanitized)
      var changes = 0
      var lastInsertRowId = -1L

      val verb = trimmed.takeWhile { !it.isWhitespace() }.uppercase()
      if (verb == "INSERT" || verb == "REPLACE") {
        db.compileStatement(sql).use { stmt ->
          bindParams(stmt, params)
          lastInsertRowId = stmt.executeInsert()
          changes = if (lastInsertRowId != -1L) 1 else 0
        }
      } else if (verb == "UPDATE" || verb == "DELETE") {
        db.compileStatement(sql).use { stmt ->
          bindParams(stmt, params)
          changes = stmt.executeUpdateDelete()
        }
      } else {
        if (params.isEmpty()) {
          db.execSQL(sql)
        } else {
          db.execSQL(sql, params.toTypedArray())
        }
      }

      return JSONObject()
        .apply {
          put("ok", true)
          put("changes", changes)
          put("lastInsertRowId", lastInsertRowId)
        }
        .toString()
    }
  }

  /** Closes the mode database. Invoke off the main/UI thread (e.g. on `sqliteDispatcher`). */
  fun closeModeDb(modeId: String) {
    val sanitized = runCatching { sanitizeModeId(modeId) }.getOrNull() ?: return
    val lock = locks.computeIfAbsent(sanitized) { Any() }
    synchronized(lock) {
      openDbs.remove(sanitized)?.let { db ->
        runCatching { db.close() }
      }
    }
  }

  private fun getOrOpen(context: Context, sanitizedId: String): SQLiteDatabase {
    val existing = openDbs[sanitizedId]
    if (existing != null && existing.isOpen) {
      return existing
    }

    val modesDir = File(context.applicationContext.filesDir, "modes")
    if (!modesDir.exists()) {
      modesDir.mkdirs()
    }
    val dbFile = File(modesDir, "$sanitizedId.db")
    require(dbFile.canonicalFile.parentFile == modesDir.canonicalFile) {
      "Invalid mode database path"
    }

    val db = SQLiteDatabase.openOrCreateDatabase(dbFile, null)
    db.enableWriteAheadLogging()
    db.execSQL("PRAGMA foreign_keys = ON")
    db.rawQuery("PRAGMA busy_timeout = 5000", null).close()
    openDbs[sanitizedId] = db
    return db
  }

  private fun sanitizeModeId(modeId: String): String {
    val cleaned =
      modeId
        .trim()
        .replace(Regex("[^a-zA-Z0-9_-]"), "_")
        .take(64)
    require(cleaned.isNotEmpty() && cleaned != "." && cleaned != "..") {
      "modeId must contain at least one valid identifier character"
    }
    return cleaned
  }

  private fun parseStringArgs(paramsJson: String): Array<String> {
    val trimmed = paramsJson.trim()
    if (trimmed.isEmpty() || trimmed == "[]") return emptyArray()
    val arr = JSONArray(trimmed)
    return Array(arr.length()) { idx ->
      if (arr.isNull(idx)) "" else arr.get(idx).toString()
    }
  }

  private fun parseRawArgs(paramsJson: String): List<Any?> {
    val trimmed = paramsJson.trim()
    if (trimmed.isEmpty() || trimmed == "[]") return emptyList()
    val arr = JSONArray(trimmed)
    return List(arr.length()) { idx ->
      if (arr.isNull(idx)) null else arr.get(idx)
    }
  }

  private fun bindParams(
    stmt: android.database.sqlite.SQLiteStatement,
    params: List<Any?>,
  ) {
    params.forEachIndexed { index, value ->
      val bindIndex = index + 1
      when (value) {
        null -> stmt.bindNull(bindIndex)
        is Boolean -> stmt.bindLong(bindIndex, if (value) 1L else 0L)
        is Int -> stmt.bindLong(bindIndex, value.toLong())
        is Long -> stmt.bindLong(bindIndex, value)
        is Number -> stmt.bindDouble(bindIndex, value.toDouble())
        else -> stmt.bindString(bindIndex, value.toString())
      }
    }
  }
}
