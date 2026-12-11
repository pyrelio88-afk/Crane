package ai.crane.android

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import ai.crane.core.SecureStoreFormat
import ai.crane.core.ServerList
import ai.crane.core.StoreUnreadable
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * 已配对电脑与设备令牌：一份 AES-GCM 容器，AES 密钥只在 Android Keystore 里。
 * 与老版逐字节同格式：prefs `crane_secure`、键 `encrypted_servers`、Keystore 别名 `ai.crane.android.device-store.v1`。
 * - 读取从不写入（升级后首次启动零写入；没有数据时也不提前生成密钥）。
 * - 读不开抛 [StoreUnreadable]，界面进恢复页；只有用户明确选「清除旧数据」才会删。
 */
class SecureStore(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences(SecureStoreFormat.PREFS, Context.MODE_PRIVATE)
    private val keyStore: KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun hasData(): Boolean = prefs.contains(SecureStoreFormat.BLOB_KEY)

    @Throws(StoreUnreadable::class)
    fun read(): ServerList {
        val encoded = prefs.getString(SecureStoreFormat.BLOB_KEY, null) ?: return ServerList.EMPTY
        val key = existingKey() ?: throw StoreUnreadable("key_missing", null)
        return ServerList.decode(SecureStoreFormat.open(key, encoded))
    }

    /** 同步写（commit），失败抛错不吞。 */
    fun write(list: ServerList) {
        val encoded = SecureStoreFormat.seal(ensureKey(), list.encode().toByteArray(Charsets.UTF_8))
        check(prefs.edit().putString(SecureStoreFormat.BLOB_KEY, encoded).commit()) { "Could not save encrypted server data" }
    }

    /** 只由恢复页在用户确认后调用：删除读不开的旧容器（密钥保留，后续写入照常可用）。 */
    fun clearUnreadable() {
        check(prefs.edit().remove(SecureStoreFormat.BLOB_KEY).commit()) { "Could not clear encrypted server data" }
    }

    private fun existingKey(): SecretKey? = try { keyStore.getKey(SecureStoreFormat.KEY_ALIAS, null) as? SecretKey } catch (_: Exception) { null }

    private fun ensureKey(): SecretKey {
        existingKey()?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(SecureStoreFormat.KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .setKeySize(256)
                .build(),
        )
        generator.generateKey()
        keyStore.load(null)
        return existingKey() ?: throw IllegalStateException("Android Keystore key is unavailable")
    }
}
