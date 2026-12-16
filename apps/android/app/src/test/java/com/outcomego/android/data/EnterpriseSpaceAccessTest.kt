package com.outcomego.android.data

import android.content.SharedPreferences
import com.outcomego.android.navigation.DeepLinkRouter
import com.outcomego.mobile.core.EnterpriseCapability
import com.outcomego.mobile.core.EnterpriseConnectionState
import com.outcomego.mobile.core.HEADER_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.HEADER_CLIENT_TYPE
import com.outcomego.mobile.core.HEADER_CLIENT_VERSION
import com.outcomego.mobile.core.HEADER_SPACE_INTENT
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.MobileRequest
import com.outcomego.mobile.core.MobileResponse
import com.outcomego.mobile.core.OUTCOMEGO_SHARED_API_PROTOCOL_VERSION
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeGoTransport
import com.outcomego.mobile.core.Session
import com.outcomego.mobile.core.SpaceKind
import com.outcomego.mobile.core.SpacePartitionKey
import com.outcomego.mobile.core.mobileJson
import com.outcomego.platform.AndroidServerUpdateCache
import com.outcomego.platform.ServerRelease
import com.outcomego.platform.ServerUpdateSnapshot
import com.outcomego.platform.ServerUpdateStatus
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException

class EnterpriseSpaceAccessTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun partitionStoresIsolateSpacesAndMigrateLegacyPersonalKeys() = runBlocking {
        val personalHash = SpacePartitionKey(SpaceKind.PERSONAL, "https://home.example.com", userId = "user-1").sha256()
        val enterpriseAHash = SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub-a.example.com", "ent_a", "user-1").sha256()
        val enterpriseBHash = SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub-b.example.com", "ent_b", "user-1").sha256()
        assertNotEquals(personalHash, enterpriseAHash)
        assertNotEquals(enterpriseAHash, enterpriseBHash)

        // Legacy session migration on readActive()
        val sessionPrefs = InMemorySharedPreferences()
        val legacySession = Session(
            server = "https://home.example.com",
            token = "tok-personal",
            userId = "user-1",
            createdAt = "2026-12-01T00:00:00Z",
        )
        sessionPrefs.edit()
            .putString("https://home.example.com|user-1", mobileJson.encodeToString(legacySession))
            .putString(AndroidSecureSessionStore.ACTIVE_ACCOUNT_KEY, "https://home.example.com|user-1")
            .apply()

        val sessionStore = AndroidSecureSessionStore(sessionPrefs)
        val migrated = sessionStore.readActive()
        assertNotNull(migrated)
        assertEquals("personal", migrated!!.spaceKind)
        assertEquals("tok-personal", sessionStore.read(personalHash)?.token)
        assertNull(sessionStore.read("https://home.example.com|user-1"))

        // Enterprise partition stored alongside personal without overwriting personal
        val entSession = Session(
            server = "https://hub-a.example.com",
            token = "tok-ent-a",
            userId = "user-1",
            createdAt = "2026-12-15T00:00:00Z",
            spaceKind = "enterprise",
            enterpriseId = "ent_a",
            enterpriseName = "Corp A",
        )
        sessionStore.write(enterpriseAHash, entSession)
        assertEquals("tok-personal", sessionStore.read(personalHash)?.token)
        assertEquals("tok-ent-a", sessionStore.read(enterpriseAHash)?.token)

        // DraftStore isolation & legacy migration
        val draftPrefs = InMemorySharedPreferences()
        draftPrefs.edit().putString("https://home.example.com|alice|conv-1", "legacy personal draft").apply()
        val draftStore = DraftStore(draftPrefs)
        draftStore.migrateLegacyPersonalAccount(listOf("https://home.example.com|alice"), personalHash)
        draftStore.put(enterpriseAHash, "conv-1", "enterprise secret draft")
        assertEquals("legacy personal draft", draftStore.get(personalHash, "conv-1"))
        assertEquals("enterprise secret draft", draftStore.get(enterpriseAHash, "conv-1"))
        assertEquals("", draftStore.get(enterpriseBHash, "conv-1"))
        draftStore.clearAccount(enterpriseAHash)
        assertEquals("legacy personal draft", draftStore.get(personalHash, "conv-1"))
        assertEquals("", draftStore.get(enterpriseAHash, "conv-1"))

        // OutboxStore isolation & legacy migration
        val outboxPrefs = InMemorySharedPreferences()
        val legacyOutbox = listOf(PendingSend("id-1", "conv-1", "personal queued"))
        outboxPrefs.edit().putString("outbox:https://home.example.com|alice", mobileJson.encodeToString(legacyOutbox)).apply()
        val outboxStore = OutboxStore(outboxPrefs)
        outboxStore.migrateLegacyPersonalAccount(listOf("https://home.example.com|alice"), personalHash)
        outboxStore.write(enterpriseAHash, listOf(PendingSend("id-2", "conv-1", "enterprise queued")))
        assertEquals(listOf("id-1"), outboxStore.read(personalHash).map { it.id })
        assertEquals(listOf("id-2"), outboxStore.read(enterpriseAHash).map { it.id })
        outboxStore.clear(enterpriseAHash)
        assertEquals(listOf("id-1"), outboxStore.read(personalHash).map { it.id })
        assertTrue(outboxStore.read(enterpriseAHash).isEmpty())

        // AttachmentCache partition isolation & clearPartition
        val personalFile = AttachmentCache.write(tempFolder.root, personalHash, "asset-1", "attachment; filename=\"doc.txt\"", "personal".toByteArray())
        val entFile = AttachmentCache.write(tempFolder.root, enterpriseAHash, "asset-1", "attachment; filename=\"doc.txt\"", "enterprise".toByteArray())
        assertTrue(personalFile.absolutePath.contains("attachments/$personalHash/"))
        assertTrue(entFile.absolutePath.contains("attachments/$enterpriseAHash/"))
        assertEquals("personal", AttachmentCache.find(tempFolder.root, personalHash, "asset-1")?.readText())
        assertEquals("enterprise", AttachmentCache.find(tempFolder.root, enterpriseAHash, "asset-1")?.readText())
        AttachmentCache.clearPartition(tempFolder.root, enterpriseAHash)
        assertNull(AttachmentCache.find(tempFolder.root, enterpriseAHash, "asset-1"))
        assertEquals("personal", AttachmentCache.find(tempFolder.root, personalHash, "asset-1")?.readText())

        // ServerUpdateCache partition isolation
        val updateCache = AndroidServerUpdateCache(InMemorySharedPreferences())
        val snap = ServerUpdateSnapshot(
            release = ServerRelease("0.2.4", 2),
            update = ServerUpdateStatus(updaterAvailable = true, status = "updating", targetVersion = "0.2.5"),
            observedAtMillis = 1_000L,
        )
        updateCache.save(personalHash, snap)
        assertNotNull(updateCache.load(personalHash, 2_000L))
        assertNull(updateCache.load(enterpriseAHash, 2_000L))
    }

    @Test
    fun validateServerSendsSpaceHeadersAndBlocksAllThreeMismatchClasses() = runBlocking {
        val capturedHeaders = mutableListOf<Map<String, String>>()
        val transport = FakeTransport { _, _, request ->
            capturedHeaders += request.headers
            when {
                request.path == "/api/auth/config" && request.headers[HEADER_SPACE_INTENT] == "enterprise" ->
                    MobileResponse(
                        200,
                        body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0","mandatoryClientCapabilities":["space_isolation_v1","hide_model_settings_v1","enterprise_disconnect_fail_closed_v1","bot_ownership_guard_v1"]}}""",
                    )
                else -> MobileResponse(200, body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"}}""")
            }
        }
        val gateway = buildGateway(transport)

        // Valid enterprise probe carries all 5 headers (including protocol and exit notice capability)
        val ok = gateway.validateServer("https://hub.acme.example", connectToEnterprise = true)
        assertTrue(ok.isSuccess)
        val headers = capturedHeaders.first()
        assertEquals("enterprise", headers[HEADER_SPACE_INTENT])
        assertEquals("android", headers[HEADER_CLIENT_TYPE])
        assertEquals("1.0.0", headers[HEADER_CLIENT_VERSION])
        assertEquals(OUTCOMEGO_SHARED_API_PROTOCOL_VERSION.toString(), headers[HEADER_CLIENT_PROTOCOL])
        assertEquals(MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES.joinToString(","), headers[HEADER_CLIENT_CAPABILITIES])
        assertTrue(ANDROID_ENTERPRISE_CLIENT_CAPABILITIES.contains(EnterpriseCapability.ENTERPRISE_EXIT_NOTICE_V1.wireValue))

        // Transport default headers cover LiveFeatureGateway & syncApi requests automatically
        val transportHeaders = AndroidOutcomeGoTransport(clientVersionProvider = { "1.2.3" }).defaultClientHeaders()
        assertEquals("android", transportHeaders[HEADER_CLIENT_TYPE])
        assertEquals("1.2.3", transportHeaders[HEADER_CLIENT_VERSION])
        assertEquals(OUTCOMEGO_SHARED_API_PROTOCOL_VERSION.toString(), transportHeaders[HEADER_CLIENT_PROTOCOL])
        assertEquals(ANDROID_ENTERPRISE_CLIENT_CAPABILITIES.joinToString(","), transportHeaders[HEADER_CLIENT_CAPABILITIES])

        // Mismatch 1: unchecked connecting to enterprise_hub
        val mismatchHub = gateway.validateServer("https://hub.acme.example", connectToEnterprise = false)
        assertTrue(mismatchHub.exceptionOrNull() is EnterpriseSpaceMismatchException)
        assertEquals("space_kind_mismatch", (mismatchHub.exceptionOrNull() as EnterpriseSpaceMismatchException).errorCode)

        // Mismatch 2: checked connecting to personal / legacy personal server (no serverKind)
        val personalGateway = buildGateway(
            FakeTransport { _, _, _ -> MobileResponse(200, body = """{"mode":"required"}""") },
        )
        val mismatchPersonal = personalGateway.validateServer("https://home.example", connectToEnterprise = true)
        assertTrue(mismatchPersonal.exceptionOrNull() is EnterpriseSpaceMismatchException)

        // Mismatch 3: employee instance blocked regardless of checkbox
        val instanceGateway = buildGateway(
            FakeTransport { _, _, _ ->
                MobileResponse(200, body = """{"mode":"required","serverKind":"enterprise_employee_instance"}""")
            },
        )
        assertTrue(instanceGateway.validateServer("https://emp-1.internal", connectToEnterprise = true).exceptionOrNull() is EnterpriseSpaceMismatchException)
        assertTrue(instanceGateway.validateServer("https://emp-1.internal", connectToEnterprise = false).exceptionOrNull() is EnterpriseSpaceMismatchException)
    }

    @Test
    fun validateServerBlocksWhenMandatoryCapabilityMissing() = runBlocking {
        val transport = FakeTransport { _, _, _ ->
            MobileResponse(
                200,
                body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0","mandatoryClientCapabilities":["space_isolation_v1","hide_model_settings_v1"]}}""",
            )
        }
        val oldClientGateway = buildGateway(
            transport = transport,
            capabilities = listOf(EnterpriseCapability.SPACE_ISOLATION_V1.wireValue),
        )
        val result = oldClientGateway.validateServer("https://hub.acme.example", connectToEnterprise = true)
        val err = result.exceptionOrNull() as? EnterpriseUpgradeBlockedException
        assertNotNull(err)
        assertTrue(err!!.compatibility.missingClientCapabilities.contains(EnterpriseCapability.HIDE_MODEL_SETTINGS_V1.wireValue))
    }

    @Test
    fun restoreSessionFailClosedForEnterpriseAndOfflineTolerantForPersonal() = runBlocking {
        val personalPrefs = InMemorySharedPreferences()
        val personalStore = AndroidSecureSessionStore(personalPrefs)
        val personalHash = SpacePartitionKey(SpaceKind.PERSONAL, "https://home.example", userId = "owner").sha256()
        personalStore.write(
            personalHash,
            Session(
                server = "https://home.example",
                token = "personal-token",
                userId = "owner",
                createdAt = "2026-12-01T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        // Personal space remains offline-tolerant when network throws IOException
        val personalGateway = buildGateway(
            transport = FakeTransport { _, _, _ -> throw IOException("offline") },
            sessionStore = personalStore,
        )
        val personalRestored = personalGateway.restoreSessionState()
        assertTrue(personalRestored is SessionRestoreResult.Restored)
        assertEquals("personal", (personalRestored as SessionRestoreResult.Restored).session.spaceKind)

        // Enterprise space 401 -> expires ONLY the enterprise entry (kept for prefilled
        // re-login) & returns EnterpriseRevoked
        val sharedPrefs = InMemorySharedPreferences()
        val sharedStore = AndroidSecureSessionStore(sharedPrefs)
        sharedStore.write(
            personalHash,
            Session("https://home.example", "personal-token", "owner", "2026-12-01T00:00:00Z", spaceKind = "personal"),
        )
        val entHash = SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub.acme.example", "ent_01", "emp_1").sha256()
        sharedStore.write(
            entHash,
            Session(
                server = "https://hub.acme.example",
                token = "ent-token",
                userId = "emp_1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "enterprise",
                enterpriseId = "ent_01",
                enterpriseName = "Acme",
            ),
        )
        val revokedGateway = buildGateway(
            transport = FakeTransport { _, _, req ->
                when (req.path) {
                    "/api/auth/config" -> MobileResponse(
                        200,
                        body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0"}}""",
                    )
                    "/api/auth/get-session" -> MobileResponse(
                        401,
                        body = """{"error":{"code":"enterprise_session_revoked","message":"Member access revoked"}}""",
                    )
                    else -> MobileResponse(404)
                }
            },
            sessionStore = sharedStore,
        )
        val revokedResult = revokedGateway.restoreSessionState()
        assertTrue(revokedResult is SessionRestoreResult.EnterpriseRevoked)
        assertEquals("", sharedStore.read(entHash)?.token)
        assertEquals("personal-token", sharedStore.read(personalHash)?.token)

        // Enterprise space network failure -> EnterprisePausedOffline & blocks write operations without falling back
        sharedStore.write(
            entHash,
            Session(
                server = "https://hub.acme.example",
                token = "ent-token-2",
                userId = "emp_1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "enterprise",
                enterpriseId = "ent_01",
                enterpriseName = "Acme",
            ),
        )
        val offlineEnterpriseGateway = buildGateway(
            transport = FakeTransport { _, _, _ -> throw IOException("Hub unreachable") },
            sessionStore = sharedStore,
        )
        val pausedResult = offlineEnterpriseGateway.restoreSessionState()
        assertTrue(pausedResult is SessionRestoreResult.EnterprisePausedOffline)
        val pausedSession = (pausedResult as SessionRestoreResult.EnterprisePausedOffline).session
        assertEquals(EnterpriseConnectionState.ENTERPRISE_PAUSED_OFFLINE, pausedSession.connectionState)
        assertEquals("https://hub.acme.example", pausedSession.server)
        // Stored credentials preserved for retry, while write operations are strictly blocked
        assertNotNull(sharedStore.read(entHash))
        val sendResult = offlineEnterpriseGateway.send("ch-1", "hello", "client-1")
        assertTrue(sendResult.exceptionOrNull() is EnterprisePausedOfflineException)

        // Enterprise space missing mandatory capability -> EnterpriseBlockedUpgrade
        val blockedGateway = buildGateway(
            transport = FakeTransport { _, _, _ ->
                MobileResponse(
                    200,
                    body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0","mandatoryClientCapabilities":["space_isolation_v1","hide_model_settings_v1"]}}""",
                )
            },
            sessionStore = sharedStore,
            capabilities = listOf(EnterpriseCapability.SPACE_ISOLATION_V1.wireValue),
        )
        val blockedResult = blockedGateway.restoreSessionState()
        assertTrue(blockedResult is SessionRestoreResult.EnterpriseBlockedUpgrade)

        // Enterprise 403 capability_missing on restore -> EnterpriseBlockedUpgrade (does NOT wipe partition)
        val cap403RestoreGateway = buildGateway(
            transport = FakeTransport { _, _, req ->
                when (req.path) {
                    "/api/auth/config" -> MobileResponse(
                        200,
                        body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0"}}""",
                    )
                    "/api/auth/get-session" -> MobileResponse(
                        403,
                        body = """{"error":{"code":"enterprise_capability_missing","message":"Upgrade required","details":{"missingCapabilities":["enterprise_exit_notice_v1"]}}}""",
                    )
                    else -> MobileResponse(404)
                }
            },
            sessionStore = sharedStore,
        )
        val cap403Restore = cap403RestoreGateway.restoreSessionState()
        assertTrue(cap403Restore is SessionRestoreResult.EnterpriseBlockedUpgrade)
        assertNotNull(sharedStore.read(entHash))
    }

    @Test
    fun pollEventsAndDeliveryStatusDistinguish403CapabilityUpgradeFromRevocation() = runBlocking {
        val entHash = SpacePartitionKey(SpaceKind.ENTERPRISE, "https://hub.acme.example", "ent_01", "emp_1").sha256()
        val entSession = Session(
            server = "https://hub.acme.example",
            token = "ent-token",
            userId = "emp_1",
            createdAt = "2026-12-15T00:00:00Z",
            spaceKind = "enterprise",
            enterpriseId = "ent_01",
            enterpriseName = "Acme",
        )

        suspend fun restoredEnterpriseGateway(
            onPoll: suspend (MobileRequest) -> MobileResponse,
        ): Pair<HttpMobileGateway, AndroidSecureSessionStore> {
            val store = AndroidSecureSessionStore(InMemorySharedPreferences())
            store.write(entHash, entSession)
            val gateway = buildGateway(
                transport = FakeTransport { _, _, req ->
                    when (req.path) {
                        "/api/auth/config" -> MobileResponse(
                            200,
                            body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0"}}""",
                        )
                        "/api/auth/get-session" -> MobileResponse(
                            200,
                            body = """{"user":{"id":"emp_1","name":"Alice"},"spaceContext":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme","policyState":"active"}}""",
                        )
                        else -> onPoll(req)
                    }
                },
                sessionStore = store,
            )
            assertTrue(gateway.restoreSessionState() is SessionRestoreResult.Restored)
            return gateway to store
        }

        // 1. 403 capability_missing -> throws EnterpriseUpgradeBlockedException and preserves stored session
        val (capGateway, capStore) = restoredEnterpriseGateway {
            MobileResponse(
                403,
                body = """{"error":{"code":"enterprise_capability_missing","message":"Missing capability","details":{"missingCapabilities":["enterprise_exit_notice_v1"]}}}""",
            )
        }
        val capError = runCatching { capGateway.pollEvents(0) }.exceptionOrNull()
        assertTrue(capError is EnterpriseUpgradeBlockedException)
        assertNotNull(capStore.read(entHash))

        // 2. 403 non-revocation (e.g. enterprise_restricted_expired) -> rethrows OutcomeGoRequestException, does NOT signOut
        val (restrictedGateway, restrictedStore) = restoredEnterpriseGateway {
            MobileResponse(
                403,
                body = """{"error":{"code":"enterprise_restricted_expired","message":"Tenant restricted"}}""",
            )
        }
        val restrictedError = runCatching { restrictedGateway.deliveryStatus("ch-1", "client-1") }.exceptionOrNull()
        assertTrue(restrictedError is OutcomeGoRequestException)
        assertNotNull(restrictedStore.read(entHash))

        // 3. 403 enterprise_session_revoked -> expires the entry but keeps it for prefilled re-login
        val (revokedGateway, revokedStore) = restoredEnterpriseGateway { req ->
            if (req.path == "/api/auth/sign-out") MobileResponse(200, body = "{}")
            else MobileResponse(
                403,
                body = """{"error":{"code":"enterprise_session_revoked","message":"Session revoked"}}""",
            )
        }
        val revokedError = runCatching { revokedGateway.pollEvents(0) }.exceptionOrNull()
        assertTrue(revokedError is SessionExpiredException)
        assertEquals("", revokedStore.read(entHash)?.token)
        assertTrue(revokedGateway.listSavedSpaces().single().needsSignIn)
    }

    @Test
    fun deepLinkRouterParsesEnterpriseInviteLinksSafely() {
        val invite = DeepLinkRouter.parseEnterpriseInvite(
            "outcomego://app/v1/enterprise/join?hub=https%3A%2F%2Fhub.corp.example&invite=inv_42",
        )
        assertNotNull(invite)
        assertEquals("https://hub.corp.example", invite!!.hubUrl)
        assertEquals("inv_42", invite.inviteToken)
        assertNull(DeepLinkRouter.parseEnterpriseInvite("outcomego://app/v1/enterprise/join?hub=https://a:b@hub.corp.example"))
    }

    @Test
    fun listSavedSpacesAndSwitchToPartitionSwitchesBetweenPersonalAndEnterprise() = runBlocking {
        val personalHash = computeSessionPartitionHash("personal", "https://home.example.com", null, "user-1")
        val entHash = computeSessionPartitionHash("enterprise", "https://hub.acme.example", "ent_01", "emp_1")
        val store = AndroidSecureSessionStore(InMemorySharedPreferences())
        store.write(
            personalHash,
            Session(
                server = "https://home.example.com",
                token = "personal-token",
                userId = "user-1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        store.write(
            entHash,
            Session(
                server = "https://hub.acme.example",
                token = "ent-token",
                userId = "emp_1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "enterprise",
                enterpriseId = "ent_01",
                enterpriseName = "Acme",
            ),
        )

        val gateway = buildGateway(
            transport = FakeTransport { server, _, req ->
                when {
                    server == "https://hub.acme.example" && req.path == "/api/auth/config" -> MobileResponse(
                        200,
                        body = """{"mode":"required","serverKind":"enterprise_hub","space":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme"},"compatibility":{"minimumClientVersion":"0.1.0"}}""",
                    )
                    server == "https://hub.acme.example" && req.path == "/api/auth/get-session" -> MobileResponse(
                        200,
                        body = """{"user":{"id":"emp_1","name":"Alice"},"spaceContext":{"spaceKind":"enterprise","enterpriseId":"ent_01","enterpriseName":"Acme","policyState":"active"}}""",
                    )
                    server == "https://home.example.com" && req.path == "/api/auth/get-session" -> MobileResponse(
                        200,
                        body = """{"user":{"id":"user-1","username":"jackson"}}""",
                    )
                    else -> MobileResponse(200, body = "{}")
                }
            },
            sessionStore = store,
        )

        val initialRestore = gateway.restoreSessionState()
        assertTrue(initialRestore is SessionRestoreResult.Restored)
        assertEquals(entHash, (initialRestore as SessionRestoreResult.Restored).session.partitionHash)

        val savedBefore = gateway.listSavedSpaces()
        assertEquals(2, savedBefore.size)
        assertEquals(entHash, savedBefore.first().partitionHash)
        assertTrue(savedBefore.any { it.partitionHash == personalHash && !it.isEnterprise })

        val switchedToPersonal = gateway.switchToPartition(personalHash)
        assertTrue(switchedToPersonal is SessionRestoreResult.Restored)
        val personalSession = (switchedToPersonal as SessionRestoreResult.Restored).session
        assertEquals(personalHash, personalSession.partitionHash)
        assertEquals("jackson", personalSession.accountName)
        assertFalse(personalSession.isEnterprise)

        val savedAfter = gateway.listSavedSpaces()
        assertEquals(personalHash, savedAfter.first().partitionHash)

        val switchedBack = gateway.switchToPartition(entHash)
        assertTrue(switchedBack is SessionRestoreResult.Restored)
        assertEquals("Alice", (switchedBack as SessionRestoreResult.Restored).session.accountName)
        assertTrue(switchedBack.session.isEnterprise)
    }

    @Test
    fun switchValidationRejectsDeadPersonalTargetAndKeepsCurrentSession() = runBlocking {
        val currentHash = computeSessionPartitionHash("personal", "https://current.example.com", null, "user-1")
        val deadHash = computeSessionPartitionHash("personal", "https://dead.example.com", null, "user-2")
        val store = AndroidSecureSessionStore(InMemorySharedPreferences())
        store.write(
            deadHash,
            Session(
                server = "https://dead.example.com",
                token = "tok-dead",
                userId = "user-2",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        store.write(
            currentHash,
            Session(
                server = "https://current.example.com",
                token = "tok-current",
                userId = "user-1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        val gateway = buildGateway(
            transport = FakeTransport { server, _, req ->
                when {
                    server == "https://dead.example.com" && req.path == "/api/auth/get-session" ->
                        MobileResponse(401, body = """{"error":{"message":"Expired"}}""")
                    req.path == "/api/auth/get-session" ->
                        MobileResponse(200, body = """{"user":{"id":"user-1","username":"jackson"}}""")
                    else -> MobileResponse(200, body = "{}")
                }
            },
            sessionStore = store,
        )
        assertTrue(gateway.restoreSessionState() is SessionRestoreResult.Restored)

        val validation = gateway.validatePartition(deadHash)
        assertTrue(validation is SpaceSwitchValidation.Rejected)
        assertTrue((validation as SpaceSwitchValidation.Rejected).needsSignIn)
        // Current session untouched; dead entry retained without its token.
        assertEquals("tok-current", store.read(currentHash)?.token)
        assertEquals("", store.read(deadHash)?.token)
        assertTrue(gateway.listSavedSpaces().first { it.partitionHash == deadHash }.needsSignIn)

        val rejected = gateway.switchToPartition(deadHash)
        assertTrue(rejected is SessionRestoreResult.SwitchRejected)
        assertEquals(currentHash, gateway.listSavedSpaces().first().partitionHash)
    }

    @Test
    fun switchValidationAllowsOfflinePersonalTarget() = runBlocking {
        val hash = computeSessionPartitionHash("personal", "https://offline.example.com", null, "user-1")
        val store = AndroidSecureSessionStore(InMemorySharedPreferences())
        store.write(
            hash,
            Session(
                server = "https://offline.example.com",
                token = "tok-offline",
                userId = "user-1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        val gateway = buildGateway(
            transport = FakeTransport { _, _, _ -> throw IOException("unreachable") },
            sessionStore = store,
        )
        assertEquals(SpaceSwitchValidation.Allowed, gateway.validatePartition(hash))
        assertEquals("tok-offline", store.read(hash)?.token)
    }

    @Test
    fun restorePersonal401ExpiresEntryAndPrefillsInsteadOfDeleting() = runBlocking {
        val hash = computeSessionPartitionHash("personal", "https://home.example.com", null, "user-1")
        val store = AndroidSecureSessionStore(InMemorySharedPreferences())
        store.write(
            hash,
            Session(
                server = "https://home.example.com",
                token = "tok-expired",
                userId = "user-1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        val gateway = buildGateway(
            transport = FakeTransport { _, _, _ ->
                MobileResponse(401, body = """{"error":{"message":"Expired"}}""")
            },
            sessionStore = store,
        )
        val result = gateway.restoreSessionState()
        assertTrue(result is SessionRestoreResult.SessionExpired)
        assertEquals("https://home.example.com", (result as SessionRestoreResult.SessionExpired).server)
        assertEquals("user-1", result.userId)
        assertEquals("", store.read(hash)?.token)
        assertTrue(gateway.listSavedSpaces().single().needsSignIn)

        // Restarting with the retained entry reports the same prefill, not a blank sign-in.
        val again = gateway.restoreSessionState()
        assertTrue(again is SessionRestoreResult.SessionExpired)
    }

    @Test
    fun stale401AfterSwitchDoesNotExpireNewSession() = runBlocking {
        val hash = computeSessionPartitionHash("personal", "https://home.example.com", null, "user-1")
        val store = AndroidSecureSessionStore(InMemorySharedPreferences())
        store.write(
            hash,
            Session(
                server = "https://home.example.com",
                token = "tok-live",
                userId = "user-1",
                createdAt = "2026-12-15T00:00:00Z",
                spaceKind = "personal",
            ),
        )
        lateinit var gateway: HttpMobileGateway
        var firstPoll = true
        gateway = buildGateway(
            transport = FakeTransport { _, _, req ->
                when {
                    req.path == "/api/auth/get-session" ->
                        MobileResponse(200, body = """{"user":{"id":"user-1","username":"jackson"}}""")
                    firstPoll -> {
                        firstPoll = false
                        // Simulate a space switch landing while this poll is in flight,
                        // then the old space's 401 arriving late.
                        gateway.switchSpaceToSignIn()
                        MobileResponse(401, body = """{"error":{"message":"Expired"}}""")
                    }
                    else -> MobileResponse(200, body = "{}")
                }
            },
            sessionStore = store,
        )
        assertTrue(gateway.restoreSessionState() is SessionRestoreResult.Restored)
        val error = runCatching { gateway.pollEvents(0) }.exceptionOrNull()
        assertTrue(error is OutcomeGoRequestException)
        assertEquals("tok-live", store.read(hash)?.token)
    }

    private fun buildGateway(
        transport: OutcomeGoTransport,
        sessionStore: AndroidSecureSessionStore = AndroidSecureSessionStore(InMemorySharedPreferences()),
        stateStore: AndroidMobileStateStore = AndroidMobileStateStore(InMemorySharedPreferences()),
        version: String = "1.0.0",
        capabilities: List<String> = ANDROID_ENTERPRISE_CLIENT_CAPABILITIES,
    ): HttpMobileGateway = HttpMobileGateway(
        appContext = null,
        transport = transport,
        sessions = sessionStore,
        syncState = stateStore,
        clientVersionProvider = { version },
        clientCapabilitiesProvider = { capabilities },
        binaryTransport = null,
    )

    private class FakeTransport(
        private val handler: suspend (String, String?, MobileRequest) -> MobileResponse,
    ) : OutcomeGoTransport {
        override suspend fun execute(server: String, token: String?, request: MobileRequest): MobileResponse =
            handler(server, token, request)
    }

    private class InMemorySharedPreferences : SharedPreferences {
        private val data = linkedMapOf<String, Any?>()

        override fun getAll(): MutableMap<String, *> = LinkedHashMap(data)
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = linkedMapOf<String, Any?>()
            private val removed = linkedSetOf<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values?.toSet() }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) { removed += key; pending.remove(key) } }
            override fun clear() = apply { clearAll = true; pending.clear(); removed.clear() }
            override fun commit(): Boolean { apply(); return true }
            override fun apply() {
                if (clearAll) data.clear()
                removed.forEach(data::remove)
                data.putAll(pending)
            }
        }
    }
}
