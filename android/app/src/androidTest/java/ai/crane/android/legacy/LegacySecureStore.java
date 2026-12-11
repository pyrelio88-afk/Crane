package ai.crane.android.legacy;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Stores server origins and device tokens in one authenticated AES-GCM blob. The AES key never leaves Android Keystore. */
/** 老版 SecureStore.java 原文（5270903），只改了包名、类名与可见性，供迁移测试用真 Keystore 按老版写、读。 */
public final class LegacySecureStore {
    private static final String ALIAS = "ai.crane.android.device-store.v1";
    private static final String PREFS = "crane_secure";
    private static final String BLOB = "encrypted_servers";
    private final SharedPreferences prefs;
    private final KeyStore keyStore;

    public LegacySecureStore(Context context) throws Exception {
        prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        ensureKey();
    }

    private void ensureKey() throws Exception {
        if (keyStore.containsAlias(ALIAS)) return;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .setKeySize(256)
                .build());
        generator.generateKey();
        keyStore.load(null);
    }

    public JSONArray read() throws Exception {
        String encoded = prefs.getString(BLOB, null);
        if (encoded == null) return new JSONArray();
        byte[] all = Base64.decode(encoded, Base64.NO_WRAP);
        if (all.length < 29) throw new IllegalStateException("Encrypted server list is incomplete");
        byte[] iv = new byte[12];
        System.arraycopy(all, 0, iv, 0, iv.length);
        byte[] ciphertext = new byte[all.length - iv.length];
        System.arraycopy(all, iv.length, ciphertext, 0, ciphertext.length);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, iv));
        return new JSONArray(new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8));
    }

    public void write(JSONArray servers) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, secretKey());
        byte[] iv = cipher.getIV();
        byte[] ciphertext = cipher.doFinal(servers.toString().getBytes(StandardCharsets.UTF_8));
        byte[] all = new byte[iv.length + ciphertext.length];
        System.arraycopy(iv, 0, all, 0, iv.length);
        System.arraycopy(ciphertext, 0, all, iv.length, ciphertext.length);
        String encoded = Base64.encodeToString(all, Base64.NO_WRAP);
        if (!prefs.edit().putString(BLOB, encoded).commit()) throw new IllegalStateException("Could not save encrypted server data");
    }

    private SecretKey secretKey() throws Exception {
        java.security.Key key = keyStore.getKey(ALIAS, null);
        if (!(key instanceof SecretKey)) throw new IllegalStateException("Android Keystore key is unavailable");
        return (SecretKey) key;
    }
}
