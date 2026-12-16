package com.outcomego.mobile.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SpaceAccessTests {
    @Test
    fun partitionKeyMatchesAllCrossPlatformVectorsByteForByte() {
        // Vector 1: personal_default_port_stripped
        val v1 = SpacePartitionKey(
            spaceKind = SpaceKind.PERSONAL,
            serverUrl = "HTTPS://Home.Example.com:443/app",
            userId = "user-1",
        )
        assertEquals("personal|https://home.example.com|__personal__|user-1", v1.canonical())
        assertEquals(
            "5cda870fe166e548ebc37cb86ddd78109d63fa5272138386f3b5b99b9fc45da1",
            v1.sha256(),
        )

        // Vector 2: personal_custom_port_local_no_auth
        val v2 = SpacePartitionKey(
            spaceKind = SpaceKind.PERSONAL,
            serverUrl = "http://127.0.0.1:8787/",
            userId = null,
        )
        assertEquals("personal|http://127.0.0.1:8787|__personal__|__local__", v2.canonical())
        assertEquals(
            "f9b24d4b505b57f5b17d5d3bb1ac4693d6523133b9c09819226363196ec21a83",
            v2.sha256(),
        )

        // Vector 3: enterprise_standard_https
        val v3 = SpacePartitionKey(
            spaceKind = SpaceKind.ENTERPRISE,
            serverUrl = "https://hub.corp-a.example",
            enterpriseId = "ent_001",
            userId = "emp_alice",
        )
        assertEquals("enterprise|https://hub.corp-a.example|ent_001|emp_alice", v3.canonical())
        assertEquals(
            "329e12fa90e9018cd60fcaddf8f25cf21ed2e60f7620a48a25c149bee11aa5b4",
            v3.sha256(),
        )

        // Vector 4: enterprise_non_default_port_and_unicode_user
        val v4 = SpacePartitionKey(
            spaceKind = SpaceKind.ENTERPRISE,
            serverUrl = "https://HUB.Corp-B.Example:8443/v1/login",
            enterpriseId = "ent-b",
            userId = "员工-007",
        )
        assertEquals("enterprise|https://hub.corp-b.example:8443|ent-b|员工-007", v4.canonical())
        assertEquals(
            "e0801533e74ab6d590fd63350ed3909603e5d7e157503294f5946de0fc5e9852",
            v4.sha256(),
        )
    }

    @Test
    fun partitionKeyRejectsEmbeddedCredentialsAndInvalidSegments() {
        assertFailsWith<IllegalArgumentException> {
            normalizeSpaceServerOrigin("https://user:pass@hub.example.com")
        }
        assertFailsWith<IllegalArgumentException> {
            SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub.example.com", enterpriseId = null, userId = "u1").canonical()
        }
        assertFailsWith<IllegalArgumentException> {
            SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub.example.com", enterpriseId = "ent|bad", userId = "u1").canonical()
        }
    }

    @Test
    fun evaluateEnterpriseCompatibilityBlocksMissingMandatoryCapabilities() {
        val result = evaluateEnterpriseCompatibility(
            client = EnterpriseClientCompatibilitySubject(
                version = "1.0.0",
                capabilities = listOf(
                    EnterpriseCapability.SPACE_ISOLATION_V1.wireValue,
                    EnterpriseCapability.ENTERPRISE_DISCONNECT_FAIL_CLOSED_V1.wireValue,
                    EnterpriseCapability.BOT_OWNERSHIP_GUARD_V1.wireValue,
                ),
            ),
            employeeInstance = null,
            hub = EnterpriseHubCompatibilityPolicy(
                minimumClientVersion = "1.0.0",
                recommendedClientVersion = "1.1.0",
            ),
        )
        assertFalse(result.allowed)
        assertEquals(EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED, result.verdict)
        assertEquals(listOf(EnterpriseCapability.HIDE_MODEL_SETTINGS_V1.wireValue), result.missingClientCapabilities)
        assertEquals("enterprise_capability_missing", result.errorCode)
        assertEquals("1.1.0", result.recommendedClientVersion)
    }

    @Test
    fun evaluateEnterpriseCompatibilityRequiresExitNoticeWhenExitingOrRestricted() {
        val result = evaluateEnterpriseCompatibility(
            client = EnterpriseClientCompatibilitySubject(
                version = "1.0.0",
                capabilities = MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
            ),
            employeeInstance = null,
            hub = EnterpriseHubCompatibilityPolicy(
                policyState = EnterprisePolicyState.EXITING,
            ),
        )
        assertFalse(result.allowed)
        assertEquals(listOf(EnterpriseCapability.ENTERPRISE_EXIT_NOTICE_V1.wireValue), result.missingClientCapabilities)
    }

    @Test
    fun evaluateEnterpriseCompatibilityAllowsWhenAllMandatoryCapabilitiesSatisfied() {
        val result = evaluateEnterpriseCompatibility(
            client = EnterpriseClientCompatibilitySubject(
                version = "1.2.0",
                capabilities = MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
            ),
            employeeInstance = EnterpriseInstanceCompatibilitySubject(
                version = "1.2.0",
                capabilities = MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
            ),
            hub = EnterpriseHubCompatibilityPolicy(
                minimumClientVersion = "1.0.0",
                minimumInstanceVersion = "1.0.0",
                recommendedClientVersion = "1.2.0",
            ),
        )
        assertTrue(result.allowed)
        assertEquals(EnterpriseCompatibilityVerdict.COMPATIBLE, result.verdict)
        assertNull(result.errorCode)
    }

    @Test
    fun evaluateEndpointSpaceIntentBlocksAllThreeMismatchClasses() {
        val uncheckedHub = evaluateEndpointSpaceIntent(connectToEnterprise = false, serverKind = ServerKind.ENTERPRISE_HUB)
        assertTrue(uncheckedHub is EndpointSpaceIntentDecision.Blocked)
        assertEquals("space_kind_mismatch", uncheckedHub.code)

        val checkedPersonal = evaluateEndpointSpaceIntent(connectToEnterprise = true, serverKind = ServerKind.PERSONAL)
        assertTrue(checkedPersonal is EndpointSpaceIntentDecision.Blocked)
        assertEquals("space_kind_mismatch", checkedPersonal.code)

        val checkedLegacy = evaluateEndpointSpaceIntent(connectToEnterprise = true, serverKind = null)
        assertTrue(checkedLegacy is EndpointSpaceIntentDecision.Blocked)
        assertEquals("space_kind_mismatch", checkedLegacy.code)

        val employeeInstanceChecked = evaluateEndpointSpaceIntent(
            connectToEnterprise = true,
            serverKind = ServerKind.ENTERPRISE_EMPLOYEE_INSTANCE,
        )
        assertTrue(employeeInstanceChecked is EndpointSpaceIntentDecision.Blocked)
        assertEquals("space_kind_mismatch", employeeInstanceChecked.code)

        val employeeInstanceUnchecked = evaluateEndpointSpaceIntent(
            connectToEnterprise = false,
            serverKind = ServerKind.ENTERPRISE_EMPLOYEE_INSTANCE,
        )
        assertTrue(employeeInstanceUnchecked is EndpointSpaceIntentDecision.Blocked)
        assertEquals("space_kind_mismatch", employeeInstanceUnchecked.code)

        assertEquals(
            EndpointSpaceIntentDecision.Allowed,
            evaluateEndpointSpaceIntent(connectToEnterprise = false, serverKind = null),
        )
        assertEquals(
            EndpointSpaceIntentDecision.Allowed,
            evaluateEndpointSpaceIntent(
                connectToEnterprise = true,
                serverKind = ServerKind.ENTERPRISE_HUB,
                enterpriseId = "ent_001",
            ),
        )
    }

    @Test
    fun parseEnterpriseInviteUrlParsesValidDeepAndWebLinksAndRejectsUnsafeInputs() {
        val deepLink = parseEnterpriseInviteUrl(
            "outcomego://app/v1/enterprise/join?hub=https%3A%2F%2FHub.Corp.Example%3A443%2F&invite=tok_123&enterpriseName=Acme+Corp",
        )
        assertNotNull(deepLink)
        assertEquals("https://hub.corp.example", deepLink.hubUrl)
        assertEquals("tok_123", deepLink.inviteToken)
        assertEquals("Acme Corp", deepLink.expectedEnterpriseName)
        assertEquals("deep_link", deepLink.source)

        val webLink = parseEnterpriseInviteUrl("https://hub.corp.example:8443/enterprise/join?invite=abc")
        assertNotNull(webLink)
        assertEquals("https://hub.corp.example:8443", webLink.hubUrl)
        assertEquals("abc", webLink.inviteToken)
        assertEquals("web_link", webLink.source)

        assertNull(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://user:pw@hub.example"))
        assertNull(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://hub.example&extra=1"))
        assertNull(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://hub.example#frag"))
        assertNull(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://hub.example&invite="))
        assertNull(parseEnterpriseInviteUrl("ftp://hub.example/enterprise/join?invite=abc"))
    }

    @Test
    fun sanitizePersonalEnterpriseTokenUsageViewStripsForbiddenFieldsAndNeverCoercesUnknownToZero() {
        val leakedReady = buildJsonObject {
            put("spaceId", "ent_001")
            put("status", "ready")
            put("totalTokens", 12345)
            put("inputTokens", 10000)
            put("outputTokens", 2345)
            put("windowLabel", "2026-12")
            put("updatedAt", "2026-12-15T10:00:00Z")
            put("model", "gpt-5")
            put("provider", "openai")
            put("costUsd", 4.5)
            put("budgetRemaining", 100)
            put("otherUserTokens", 99999)
        }
        val cleanReady = sanitizePersonalEnterpriseTokenUsageView(leakedReady)
        assertEquals("enterprise", cleanReady.spaceMode)
        assertEquals("ent_001", cleanReady.spaceId)
        assertEquals("ready", cleanReady.status)
        assertEquals(12345L, cleanReady.totalTokens)
        assertEquals(10000L, cleanReady.inputTokens)
        assertEquals(2345L, cleanReady.outputTokens)
        assertEquals("2026-12", cleanReady.windowLabel)
        assertEquals("2026-12-15T10:00:00Z", cleanReady.updatedAt)

        val updating = sanitizePersonalEnterpriseTokenUsageView(
            buildJsonObject {
                put("spaceId", "ent_001")
                put("status", "updating")
                put("totalTokens", 0)
                put("inputTokens", 0)
            },
        )
        assertEquals("updating", updating.status)
        assertNull(updating.totalTokens)
        assertNull(updating.inputTokens)
        assertNull(updating.outputTokens)

        val missingCountReady = sanitizePersonalEnterpriseTokenUsageView(
            buildJsonObject {
                put("spaceId", "ent_001")
                put("status", "ready")
            },
        )
        assertEquals("unknown", missingCountReady.status)
        assertNull(missingCountReady.totalTokens)
    }

    @Test
    fun sessionDeserializesLegacyJsonWithBackwardCompatibleDefaults() {
        val legacyJson = """{"server":"https://home.example.com","token":"secret","userId":"user-1","createdAt":"2026-12-01T00:00:00Z"}"""
        val decoded = mobileJson.decodeFromString(Session.serializer(), legacyJson)
        assertEquals("personal", decoded.spaceKind)
        assertNull(decoded.enterpriseId)
        assertNull(decoded.enterpriseName)
        assertNull(decoded.ownershipId)
        assertEquals("active", decoded.policyState)
        assertEquals(emptyList(), decoded.grantedCapabilities)
        assertEquals(
            "5cda870fe166e548ebc37cb86ddd78109d63fa5272138386f3b5b99b9fc45da1",
            decoded.partitionHash(),
        )
        assertFalse(decoded.toString().contains("secret"))
    }

    @Test
    fun parsePersonalTokenUsageDetailsViewParsesFourDimensionsAndRejectsEnterprise() {
        val raw = buildJsonObject {
            put("spaceMode", "personal")
            put("period", "7d")
            put("bucketGranularity", "day")
            put("rangeStartAt", "2026-12-10T00:00:00Z")
            put("rangeEndAt", "2026-12-16T23:59:59Z")
            put("status", "partial")
            put(
                "summary",
                buildJsonObject {
                    put("totalTokens", 3000)
                    put("inputTokens", 2200)
                    put("cachedInputTokens", 400)
                    put("outputTokens", 800)
                    put("reasoningTokens", 150)
                    put("invocationCount", 4)
                    put("knownInvocationCount", 3)
                    put("unknownInvocationCount", 1)
                    put("notApplicableInvocationCount", 0)
                },
            )
            put(
                "byPeriod",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("bucketKey", "2026-12-16")
                            put("label", "12-16")
                            put("startAt", "2026-12-16T00:00:00Z")
                            put("endAt", "2026-12-16T23:59:59Z")
                            put("totalTokens", 3000)
                            put("inputTokens", 2200)
                            put("outputTokens", 800)
                            put("invocationCount", 4)
                            put("knownInvocationCount", 3)
                            put("unknownInvocationCount", 1)
                        },
                    ),
                ),
            )
            put(
                "byModel",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("key", "magpie01::deepseek-v4.1-flash")
                            put("providerId", "magpie01")
                            put("providerName", "magpie01")
                            put("modelId", "deepseek-v4.1-flash")
                            put("modelName", "DeepSeek V4.1 Flash")
                            put("sharePercent", 100.0)
                            put("totalTokens", 3000)
                            put("invocationCount", 4)
                            put("knownInvocationCount", 3)
                        },
                    ),
                ),
            )
            put(
                "byBot",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("key", "__system__")
                            put("system", true)
                            put("deleted", false)
                            put("sharePercent", 100.0)
                            put("totalTokens", 3000)
                            put("invocationCount", 4)
                            put("knownInvocationCount", 3)
                        },
                    ),
                ),
            )
            put(
                "byTaskType",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("taskType", "cloud_computer")
                            put("sharePercent", 100.0)
                            put("totalTokens", 3000)
                            put("invocationCount", 4)
                            put("knownInvocationCount", 3)
                        },
                    ),
                ),
            )
            put("updatedAt", "2026-12-16T01:00:00Z")
        }

        val parsed = parsePersonalTokenUsageDetailsView(raw)
        assertEquals(PersonalUsagePeriod.LAST_7_DAYS, parsed.period)
        assertEquals("partial", parsed.status)
        assertEquals(3000L, parsed.summary.totalTokens)
        assertEquals(1, parsed.summary.unknownInvocationCount)
        assertEquals(1, parsed.byPeriod.size)
        assertEquals("DeepSeek V4.1 Flash", parsed.byModel.first().modelName)
        assertTrue(parsed.byBot.first().system)
        assertEquals(UsageTaskType.CLOUD_COMPUTER, parsed.byTaskType.first().taskType)

        assertFailsWith<IllegalArgumentException> {
            parsePersonalTokenUsageDetailsView(buildJsonObject { put("spaceMode", "enterprise") })
        }
    }
}
