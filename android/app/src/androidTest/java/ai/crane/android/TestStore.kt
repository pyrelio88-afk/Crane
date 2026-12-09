package ai.crane.android

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import ai.crane.core.SecureStoreFormat
import java.io.File
import java.security.MessageDigest

/** 测试里直接看 / 清 SecureStore 的 prefs 文件（同一 uid，instrumentation 与应用同进程）。 */
object TestStore {
    val context: Context get() = ApplicationProvider.getApplicationContext()
    val prefsFile: File get() = File(context.applicationInfo.dataDir, "shared_prefs/${SecureStoreFormat.PREFS}.xml")

    fun wipe() {
        check(context.getSharedPreferences(SecureStoreFormat.PREFS, Context.MODE_PRIVATE).edit().clear().commit())
    }

    fun putRaw(value: String) {
        check(context.getSharedPreferences(SecureStoreFormat.PREFS, Context.MODE_PRIVATE).edit().putString(SecureStoreFormat.BLOB_KEY, value).commit())
    }

    fun rawBlob(): String? = context.getSharedPreferences(SecureStoreFormat.PREFS, Context.MODE_PRIVATE).getString(SecureStoreFormat.BLOB_KEY, null)

    fun fileDigest(): String = if (!prefsFile.exists()) "absent" else
        MessageDigest.getInstance("SHA-256").digest(prefsFile.readBytes()).joinToString("") { "%02x".format(it) } + "@" + prefsFile.lastModified()
}
