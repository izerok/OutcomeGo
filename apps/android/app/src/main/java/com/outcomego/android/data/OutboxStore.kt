package com.outcomego.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.outcomego.mobile.core.mobileJson
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString

/** Durable, space-partition-scoped user-message queue. Attachments are already uploaded before enqueueing. */
class OutboxStore internal constructor(
    private val preferences: SharedPreferences,
) {
    constructor(context: Context) : this(
        EncryptedSharedPreferences.create(
            context,
            "mobile-outbox",
            MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build(),
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ),
    )

    fun read(partitionHash: String): List<PendingSend> =
        preferences.getString(key(partitionHash), null)
            ?.let { runCatching { mobileJson.decodeFromString<List<PendingSend>>(it) }.getOrNull() }
            .orEmpty()

    fun write(partitionHash: String, sends: List<PendingSend>) {
        preferences.edit()
            .putString(key(partitionHash), mobileJson.encodeToString(sends))
            .apply()
    }

    fun clear(partitionHash: String) {
        preferences.edit().remove(key(partitionHash)).apply()
    }

    /** Idempotently migrates legacy `server|userId` or `server|accountName` outbox entries into a personal partition. */
    fun migrateLegacyPersonalAccount(legacyKeys: List<String>, targetPartitionHash: String) {
        val existingTarget = read(targetPartitionHash).toMutableList()
        val seenIds = existingTarget.mapTo(HashSet()) { it.id }
        val edit = preferences.edit()
        var changed = false
        for (legacy in legacyKeys.distinct()) {
            if (legacy.isBlank() || legacy == targetPartitionHash) continue
            val legacyStorageKey = key(legacy)
            val raw = preferences.getString(legacyStorageKey, null) ?: continue
            val legacyItems = runCatching { mobileJson.decodeFromString<List<PendingSend>>(raw) }.getOrNull().orEmpty()
            for (item in legacyItems) {
                if (seenIds.add(item.id)) existingTarget += item
            }
            edit.remove(legacyStorageKey)
            changed = true
        }
        if (changed) {
            if (existingTarget.isNotEmpty()) {
                edit.putString(key(targetPartitionHash), mobileJson.encodeToString(existingTarget))
            }
            edit.apply()
        }
    }

    private fun key(partitionHash: String) = "outbox:$partitionHash"
}
