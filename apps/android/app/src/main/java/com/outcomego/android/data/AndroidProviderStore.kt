package com.outcomego.android.data

import android.content.Context
import android.provider.Settings
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.outcomego.mobile.network.ProviderConsentStore
import com.outcomego.mobile.network.ProviderCredentialStore
import java.security.MessageDigest
import java.util.UUID

class AndroidProviderStore(context: Context) : ProviderCredentialStore, ProviderConsentStore {
    private val appContext = context.applicationContext
    private val preferences = EncryptedSharedPreferences.create(
        appContext,
        "mobile-network-provider",
        MasterKey.Builder(appContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    val hardwareFingerprint: String? by lazy {
        runCatching {
            val raw = Settings.Secure.getString(appContext.contentResolver, Settings.Secure.ANDROID_ID)
                ?.trim()
                ?.lowercase()
                ?.takeIf { it.isNotEmpty() }
                ?: return@runCatching null
            digest("$FINGERPRINT_NAMESPACE:$raw")
        }.getOrNull()
    }

    val machineId: String
        get() = preferences.getString(MACHINE_ID, null)
            ?: (hardwareFingerprint?.let(::deriveMachineIdFromFingerprint) ?: UUID.randomUUID().toString()).also {
                preferences.edit().putString(MACHINE_ID, it).apply()
            }

    override suspend fun read(serverUrl: String, machineId: String): String? =
        preferences.getString(credentialKey(serverUrl, machineId), null)

    override suspend fun write(serverUrl: String, machineId: String, credential: String) {
        preferences.edit().putString(credentialKey(serverUrl, machineId), credential).apply()
    }

    override suspend fun clear(serverUrl: String, machineId: String) {
        preferences.edit().remove(credentialKey(serverUrl, machineId)).apply()
    }

    override suspend fun isAllowed(serverUrl: String, deploymentId: String): Boolean =
        preferences.getBoolean(consentKey(serverUrl, deploymentId), false)

    override suspend fun setAllowed(serverUrl: String, deploymentId: String, allowed: Boolean) {
        preferences.edit().putBoolean(consentKey(serverUrl, deploymentId), allowed).apply()
    }

    private fun credentialKey(serverUrl: String, machineId: String) =
        "credential:${digest("$serverUrl|$machineId")}"

    private fun consentKey(serverUrl: String, deploymentId: String) =
        "consent:${digest("$serverUrl|$deploymentId")}"

    private fun digest(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun deriveMachineIdFromFingerprint(fingerprint: String): String {
        val bytes = MessageDigest.getInstance("SHA-256")
            .digest("$MACHINE_ID_NAMESPACE:${fingerprint.trim().lowercase()}".toByteArray(Charsets.UTF_8))
            .copyOf(16)
        bytes[6] = ((bytes[6].toInt() and 0x0f) or 0x50).toByte()
        bytes[8] = ((bytes[8].toInt() and 0x3f) or 0x80).toByte()
        val hex = bytes.joinToString("") { "%02x".format(it) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20, 32)}"
    }

    private companion object {
        const val MACHINE_ID = "machine-id"
        const val FINGERPRINT_NAMESPACE = "outcomego:host-machine:fingerprint:v1:android"
        const val MACHINE_ID_NAMESPACE = "outcomego:host-machine:id:v1"
    }
}
