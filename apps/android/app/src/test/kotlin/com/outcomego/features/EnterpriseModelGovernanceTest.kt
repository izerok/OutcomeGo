package com.outcomego.features

import com.outcomego.android.data.ANDROID_ENTERPRISE_CLIENT_CAPABILITIES
import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EnterpriseModelGovernanceTest {
    @Test
    fun androidClientDeclaresAllFourMandatoryEnterpriseCapabilities() {
        assertEquals(MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES.size, ANDROID_ENTERPRISE_CLIENT_CAPABILITIES.size)
        assertTrue(ANDROID_ENTERPRISE_CLIENT_CAPABILITIES.containsAll(MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES))
        assertTrue(ANDROID_ENTERPRISE_CLIENT_CAPABILITIES.containsAll(MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES))
        assertTrue("hide_model_settings_v1" in ANDROID_ENTERPRISE_CLIENT_CAPABILITIES)
        assertTrue("space_isolation_v1" in ANDROID_ENTERPRISE_CLIENT_CAPABILITIES)
        assertTrue("enterprise_disconnect_fail_closed_v1" in ANDROID_ENTERPRISE_CLIENT_CAPABILITIES)
        assertTrue("bot_ownership_guard_v1" in ANDROID_ENTERPRISE_CLIENT_CAPABILITIES)
        assertTrue("enterprise_exit_notice_v1" in ANDROID_ENTERPRISE_CLIENT_CAPABILITIES)
    }

    @Test
    fun enterpriseSettingsHideModelAndImageGenEntriesAndShowReadOnlyTokenUsage() {
        val enterpriseEntries = visibleServerSettingsEntries(isEnterpriseSpace = true)
        assertFalse(SettingsServerEntry.AI_MODEL in enterpriseEntries)
        assertFalse(SettingsServerEntry.IMAGE_GENERATION in enterpriseEntries)
        assertTrue(SettingsServerEntry.TOKEN_USAGE in enterpriseEntries)
        assertTrue(SettingsServerEntry.REALTIME_VOICE in enterpriseEntries)

        val personalEntries = visibleServerSettingsEntries(isEnterpriseSpace = false)
        assertTrue(SettingsServerEntry.AI_MODEL in personalEntries)
        assertTrue(SettingsServerEntry.IMAGE_GENERATION in personalEntries)
        assertFalse(SettingsServerEntry.TOKEN_USAGE in personalEntries)
    }

    @Test
    fun liveGatewayLoadsAndSanitizesEnterpriseTokenUsageView() = runBlocking {
        var requestedPath: String? = null
        val api = object : MobileFeatureApi {
            override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject {
                requestedPath = "$method $path"
                return buildJsonObject {
                    put("spaceMode", "enterprise")
                    put("spaceId", "ent_001")
                    put("status", "ready")
                    put("totalTokens", 45678)
                    put("inputTokens", 30000)
                    put("outputTokens", 15678)
                    put("windowLabel", "2026-12")
                    put("updatedAt", "2026-12-15T12:00:00Z")
                    // Simulated forbidden fields that must never survive sanitization
                    put("model", "gpt-5-enterprise")
                    put("provider", "openai")
                    put("accountLabel", "corp-key-1")
                    put("costUsd", 19.99)
                    put("budgetRemaining", 500)
                    put("otherUserTokens", 999999)
                }
            }

            override suspend fun upload(path: String, uri: String): JsonObject = JsonObject(emptyMap())
        }
        val gateway = LiveFeatureGateway(api)
        val usage = gateway.loadEnterpriseTokenUsage("ent_001").getOrThrow()

        assertEquals("GET /api/workspace/token-usage", requestedPath)
        assertEquals("enterprise", usage.spaceMode)
        assertEquals("ent_001", usage.spaceId)
        assertEquals("ready", usage.status)
        assertEquals(45678L, usage.totalTokens)
        assertEquals(30000L, usage.inputTokens)
        assertEquals(15678L, usage.outputTokens)
        assertEquals("2026-12", usage.windowLabel)
        assertEquals("2026-12-15T12:00:00Z", usage.updatedAt)

        val formattedZh = formatEnterpriseTokenUsageDisplay(usage, useChinese = true)
        assertEquals("45,678", formattedZh.totalTokensText)
        assertEquals("30,000", formattedZh.inputTokensText)
        assertEquals("15,678", formattedZh.outputTokensText)
        assertEquals("2026-12", formattedZh.windowLabelText)
        assertNull(formattedZh.statusNotice)
    }

    @Test
    fun enterpriseTokenUsageDisplayShowsUnknownAndNeverZeroWhenMissingOrUpdating() {
        val updatingView = PersonalEnterpriseTokenUsageView(
            spaceId = "ent_001",
            status = "updating",
            totalTokens = null,
            inputTokens = null,
            outputTokens = null,
            windowLabel = "current_period",
            updatedAt = null,
        )
        val zhUpdating = formatEnterpriseTokenUsageDisplay(updatingView, useChinese = true)
        assertEquals("未知", zhUpdating.totalTokensText)
        assertEquals("未知", zhUpdating.inputTokensText)
        assertEquals("未知", zhUpdating.outputTokensText)
        assertEquals("当前统计周期", zhUpdating.windowLabelText)
        assertEquals("未知", zhUpdating.updatedAtText)
        assertNotEquals("0", zhUpdating.totalTokensText)
        assertTrue(zhUpdating.statusNotice!!.contains("未知"))

        val enUnknown = formatEnterpriseTokenUsageDisplay(
            PersonalEnterpriseTokenUsageView(
                spaceId = "ent_001",
                status = "unknown",
                totalTokens = null,
                windowLabel = "current_period",
                updatedAt = null,
            ),
            useChinese = false,
        )
        assertEquals("Unknown", enUnknown.totalTokensText)
        assertEquals("Unknown", enUnknown.inputTokensText)
        assertEquals("Unknown", enUnknown.outputTokensText)
        assertNotEquals("0", enUnknown.totalTokensText)
    }
}
