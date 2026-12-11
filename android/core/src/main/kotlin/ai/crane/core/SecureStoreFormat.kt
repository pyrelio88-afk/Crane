package ai.crane.core

import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * 老版 SecureStore 的容器格式，逐字节不变（见 work/native-android-plan.md §3）：
 * SharedPreferences `crane_secure` 键 `encrypted_servers`，值是 Base64.NO_WRAP( IV[12] || AES-GCM 密文 || tag[16] )，
 * 明文是 JSON 数组。这里只放与 Keystore 无关的纯函数，密钥由调用方给（设备上是 AndroidKeyStore 的
 * `ai.crane.android.device-store.v1`，JVM 单测里是普通 AES 密钥）。
 */
object SecureStoreFormat {
    const val PREFS = "crane_secure"
    const val BLOB_KEY = "encrypted_servers"
    const val KEY_ALIAS = "ai.crane.android.device-store.v1"
    const val TRANSFORMATION = "AES/GCM/NoPadding"
    const val IV_BYTES = 12
    const val TAG_BITS = 128
    /** 老版：长度 < 29 字节视为损坏（12 IV + 16 tag + 至少 1 字节密文）。 */
    const val MIN_BYTES = 29

    /** 解开一份容器；任何一步失败都抛 [StoreUnreadable]，调用方绝不能因此覆盖原数据。 */
    fun open(key: SecretKey, encoded: String): ByteArray {
        val all = try { Base64.getDecoder().decode(encoded) } catch (e: IllegalArgumentException) { throw StoreUnreadable("bad_base64", e) }
        if (all.size < MIN_BYTES) throw StoreUnreadable("too_short", null)
        val iv = all.copyOfRange(0, IV_BYTES)
        val ciphertext = all.copyOfRange(IV_BYTES, all.size)
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
            cipher.doFinal(ciphertext)
        } catch (e: Exception) { throw StoreUnreadable("decrypt", e) }
    }

    /** 加密一份明文；IV 由密码提供方随机生成（AndroidKeyStore 要求 randomized encryption）。 */
    fun seal(key: SecretKey, plaintext: ByteArray): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        check(iv != null && iv.size == IV_BYTES) { "unexpected GCM IV length" }
        val ciphertext = cipher.doFinal(plaintext)
        val all = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, all, 0, iv.size)
        System.arraycopy(ciphertext, 0, all, iv.size, ciphertext.size)
        return Base64.getEncoder().encodeToString(all)
    }
}

class StoreUnreadable(val reason: String, cause: Throwable?) : Exception("secure store unreadable: $reason", cause)

/**
 * 已配对电脑列表（明文 JSON 数组）。每一项按原始 JSON 保留：不认识的字段、甚至不是对象的项都原样写回，
 * 只追加新字段（addresses），老字段名与语义不变 → 新版写的数据老版也能读。
 */
class ServerList private constructor(val entries: List<JsonElement>) {
    val records: List<ServerRecord> get() = entries.mapNotNull { (it as? JsonObject)?.let(::ServerRecord) }

    fun encode(): String = CraneJson.encodeToString(JsonArray.serializer(), JsonArray(entries))

    /** 与老版 upsertServer 同语义：去掉同 origin 的旧项，新项追加到末尾。 */
    fun upsert(record: ServerRecord): ServerList =
        ServerList(entries.filterNot { (it as? JsonObject)?.str("origin") == record.origin } + record.raw)

    /** 与老版 forgetLocally 同语义：删掉同 deviceId 的全部项。 */
    fun remove(deviceId: String): ServerList =
        ServerList(entries.filterNot { (it as? JsonObject)?.str("deviceId") == deviceId })

    fun update(deviceId: String, transform: (ServerRecord) -> ServerRecord): ServerList =
        ServerList(entries.map { e -> val o = e as? JsonObject; if (o != null && o.str("deviceId") == deviceId) transform(ServerRecord(o)).raw else e })

    companion object {
        val EMPTY = ServerList(emptyList())
        fun of(records: List<ServerRecord>) = ServerList(records.map { it.raw })
        fun decode(plain: ByteArray): ServerList = decode(String(plain, Charsets.UTF_8))
        fun decode(plain: String): ServerList {
            val parsed = try { CraneJson.parseToJsonElement(plain) } catch (e: Exception) { throw StoreUnreadable("not_json", e) }
            val arr = parsed as? JsonArray ?: throw StoreUnreadable("not_array", null)
            return ServerList(arr.toList())
        }
    }
}

/** 一台已配对电脑。raw 是存储里的原始对象；所有修改都通过 [JsonObject.with] 保留其余字段。 */
class ServerRecord(val raw: JsonObject) {
    val origin: String get() = raw.string("origin")
    val token: String get() = raw.string("token")
    val deviceId: String get() = raw.string("deviceId")
    /** TLS 叶子证书 SHA-256 指纹（cert256，大写 hex 或空串）；非空时按指纹钉扎、不校验主机名。 */
    val cert256: String get() = raw.string("cert256")
    val name: String get() = raw.str("name")?.takeIf { it.isNotBlank() && it != "null" } ?: "Crane computer"
    val check: String? get() = raw.str("check")
    /** 新版追加的字段：/api/connection 给出的备选地址（多地址备选）。老版不认识，会原样保留。 */
    val addresses: List<String> get() = raw.strings("addresses")

    /** 主地址在前，然后是备选地址。 */
    val candidates: List<String> get() = (listOf(origin) + addresses).distinct()

    fun withAddresses(list: List<String>): ServerRecord = ServerRecord(raw.with("addresses" to if (list.isEmpty()) null else toJsonElement(list)))
    fun withName(name: String): ServerRecord = ServerRecord(raw.with("name" to JsonPrimitive(name)))
}
