package com.outcomego.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/** Drafts are scoped to a space partition and conversation, encrypted at rest on this device. */
class DraftStore internal constructor(
    private val preferences: SharedPreferences,
) {
    constructor(context: Context) : this(
        EncryptedSharedPreferences.create(
            context,
            "conversation-drafts",
            MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ),
    )

    fun get(partitionHash: String, conversationId: String): String =
        preferences.getString(key(partitionHash, conversationId), "").orEmpty()

    fun put(partitionHash: String, conversationId: String, value: String) {
        preferences.edit().putString(key(partitionHash, conversationId), value).apply()
    }

    fun clearAccount(partitionHash: String) {
        val prefix = "$partitionHash|"
        preferences.edit().also { edit ->
            preferences.all.keys.filter { it.startsWith(prefix) }.forEach { key -> edit.remove(key) }
        }.apply()
    }

    /** Idempotently migrates legacy `server|userId` or `server|accountName` drafts into a personal partition. */
    fun migrateLegacyPersonalAccount(legacyScopes: List<String>, targetPartitionHash: String) {
        val allEntries = preferences.all
        val edit = preferences.edit()
        var changed = false
        for (legacy in legacyScopes.distinct()) {
            if (legacy.isBlank() || legacy == targetPartitionHash) continue
            val prefix = "$legacy|"
            for ((existingKey, rawValue) in allEntries) {
                if (!existingKey.startsWith(prefix) || rawValue !is String) continue
                val conversationId = existingKey.removePrefix(prefix)
                val targetKey = key(targetPartitionHash, conversationId)
                if (!preferences.contains(targetKey) && rawValue.isNotEmpty()) {
                    edit.putString(targetKey, rawValue)
                }
                edit.remove(existingKey)
                changed = true
            }
        }
        if (changed) edit.apply()
    }

    private fun key(partitionHash: String, conversationId: String) = "$partitionHash|$conversationId"
}
