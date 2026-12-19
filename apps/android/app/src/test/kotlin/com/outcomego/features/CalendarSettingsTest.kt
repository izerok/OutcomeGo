package com.outcomego.features

import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.OutcomeGoError
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.mobileJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarSettingsTest {
    private fun json(source: String): JsonObject = mobileJson.parseToJsonElement(source).jsonObject
    private fun notFound() = OutcomeGoRequestException(OutcomeGoError(status = 404, code = "not_found", message = "Missing"))

    private class FakeApi(val answer: (HttpMethod, String, JsonObject?) -> JsonObject) : MobileFeatureApi {
        val calls = mutableListOf<Triple<HttpMethod, String, JsonObject?>>()
        override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject {
            calls += Triple(method, path, body)
            return answer(method, path, body)
        }
        override suspend fun upload(path: String, uri: String): JsonObject = error("unused")
    }

    private val feeds = """{"items":[{"id":"f1","name":"Phone","kinds":["todo","goal_due"],"includeLinks":false,"createdAt":"2026-12-10T00:00:00Z","lastUsedAt":null}]}"""
    private val accounts = """{"items":[{"id":"a1","name":"Mac","kinds":["todo"],"includeTasks":true,"writable":true,"includeLinks":false,"createdAt":"2026-12-10T00:00:00Z","lastUsedAt":"2026-12-10T01:00:00Z"}]}"""

    @Test
    fun aServerThatKnowsNeitherRouteHidesTheCalendarEntry() = runBlocking {
        val api = FakeApi { _, _, _ -> throw notFound() }
        assertNull(LiveFeatureGateway(api).loadCalendarSettings().getOrThrow())
        // Capabilities are asked first, then the feed list, and nothing else.
        assertEquals(listOf("/api/calendar/capabilities", "/api/calendar/feeds"), api.calls.map { it.second })
    }

    @Test
    fun anOlderServerWithOnlyFeedsOffersSubscriptionsButNoSyncAccounts() = runBlocking {
        val api = FakeApi { _, path, _ -> if (path == "/api/calendar/feeds") json(feeds) else throw notFound() }
        val state = LiveFeatureGateway(api).loadCalendarSettings().getOrThrow()!!
        assertEquals(listOf("Phone"), state.subscriptions.map { it.name })
        assertEquals(listOf("todo", "goal_due"), state.subscriptions.single().kinds)
        assertNull(state.syncAccounts)
        assertFalse(api.calls.any { it.second.contains("sync-accounts") })
    }

    @Test
    fun aNewServerOffersBoth() = runBlocking {
        val api = FakeApi { _, path, _ ->
            when (path) {
                "/api/calendar/capabilities" -> json("""{"feeds":true,"syncAccounts":true,"writeBackKinds":["todo"]}""")
                "/api/calendar/feeds" -> json(feeds)
                "/api/calendar/sync-accounts" -> json(accounts)
                else -> throw notFound()
            }
        }
        val state = LiveFeatureGateway(api).loadCalendarSettings().getOrThrow()!!
        val account = state.syncAccounts!!.single()
        assertEquals(listOf("a1", "Mac", true, true), listOf(account.id, account.name, account.writable, account.includeTasks))
        assertEquals("2026-12-10T01:00:00Z", account.lastUsedAt)
    }

    @Test
    fun aRealFailureIsNotMistakenForAnOldServer() = runBlocking {
        val api = FakeApi { _, _, _ -> throw OutcomeGoRequestException(OutcomeGoError(status = 500, code = "internal", message = "Boom")) }
        assertTrue(LiveFeatureGateway(api).loadCalendarSettings().isFailure)
    }

    @Test
    fun creatingAnAccountSendsTheChosenSettingsAndReturnsTheOneTimeSecret() = runBlocking {
        val api = FakeApi { _, _, _ ->
            json("""{"id":"a2","name":"Tablet","kinds":["todo","scheduled_once"],"includeTasks":false,"writable":true,"includeLinks":false,"createdAt":"x","lastUsedAt":null,
                "serverUrl":"https://calendar.example.test/caldav/","username":"user-1","password":"secret-1","insecureTransport":false}""")
        }
        val created = LiveFeatureGateway(api).createCalendarSyncAccount(NewCalendarSyncAccount("Tablet", listOf("todo", "scheduled_once"), includeTasks = false, writable = true, includeLinks = true)).getOrThrow()
        assertEquals(Triple(HttpMethod.POST, "/api/calendar/sync-accounts", true), Triple(api.calls[0].first, api.calls[0].second, api.calls[0].third!!["writable"].toString().toBoolean()))
        assertEquals("Tablet", api.calls[0].third!!["name"]!!.toString().trim('"'))
        // The link setting a subscription already had is now offered for a sync account too.
        assertEquals("true", api.calls[0].third!!["includeLinks"].toString())
        assertEquals(listOf("user-1", "secret-1"), listOf(created.username, created.password))
        val secret = created.secret()
        assertEquals("https://calendar.example.test/caldav/", secret.serverUrl)
        assertFalse(secret.insecure)
    }

    @Test
    fun subscriptionActionsUseTheFeedRoutesAndEncodeIds() = runBlocking {
        val api = FakeApi { _, _, _ -> json("""{"id":"f/1","name":"Phone","kinds":["todo"],"includeLinks":true,"createdAt":"x","lastUsedAt":null,"url":"https://calendar.example.test/feed/abc.ics"}""") }
        val gateway = LiveFeatureGateway(api)
        val rotated = gateway.rotateCalendarSubscription("f/1").getOrThrow()
        gateway.revokeCalendarSubscription("f/1").getOrThrow()
        gateway.setCalendarSyncAccountWritable("a 1", false).getOrThrow()
        assertEquals("https://calendar.example.test/feed/abc.ics", rotated.url)
        assertEquals(
            listOf(
                HttpMethod.POST to "/api/calendar/feeds/f%2F1/rotate",
                HttpMethod.DELETE to "/api/calendar/feeds/f%2F1",
                HttpMethod.PATCH to "/api/calendar/sync-accounts/a%201",
            ),
            api.calls.map { it.first to it.second },
        )
    }

    @Test
    fun addressNoticesWarnAboutPlainHttpAndAddressesOtherDevicesCannotReach() {
        assertEquals(emptyList<CalendarAddressNotice>(), calendarAddressNotices("https://calendar.example.test/caldav/", false))
        assertEquals(listOf(CalendarAddressNotice.Insecure), calendarAddressNotices("http://calendar.example.test/caldav/", true))
        assertEquals(listOf(CalendarAddressNotice.LocalOnly), calendarAddressNotices("http://localhost:8787/caldav/", false))
        assertTrue(isLocalCalendarAddress("http://127.0.0.1:8787/caldav/"))
        assertTrue(isLocalCalendarAddress("http://[::1]:8787/caldav/"))
        assertFalse(isLocalCalendarAddress("https://calendar.example.test/"))
        assertFalse(isLocalCalendarAddress("not a url"))
    }

    @Test
    fun sharingNeverIncludesThePassword() {
        val text = calendarShareText("Mac", "https://calendar.example.test/caldav/", "user-1")
        assertTrue(text.contains("user-1"))
        assertFalse(text.contains("secret"))
        assertEquals("To-dos", calendarKindLabel("todo", chinese = false))
        assertEquals("待办", calendarKindLabel("todo", chinese = true))
    }

    @Test
    fun oneItemListServesBothConnectionTypes() {
        // A sync account reads the same items as a subscription; what it may change is decided by the server.
        assertTrue(CALENDAR_ITEM_KINDS.contains("follow_up"))
        assertTrue(CALENDAR_ITEM_KINDS.contains("routine_run"))
        assertEquals(CALENDAR_ITEM_KINDS.size, CALENDAR_ITEM_KINDS.toSet().size)
        assertTrue(CALENDAR_ITEM_KINDS.none { calendarKindLabel(it, chinese = false) == it })
    }

    @Test
    fun connectionsListSubscriptionLinksThenSyncAccounts() = runBlocking {
        val api = FakeApi { _, path, _ ->
            when (path) {
                "/api/calendar/capabilities" -> json("""{"feeds":true,"syncAccounts":true,"writeBackKinds":["todo"]}""")
                "/api/calendar/feeds" -> json(feeds)
                "/api/calendar/sync-accounts" -> json(accounts)
                else -> throw notFound()
            }
        }
        val state = LiveFeatureGateway(api).loadCalendarSettings().getOrThrow()!!
        val connections = state.connections()
        assertEquals(listOf("f1", "a1"), connections.map { it.id })
        assertEquals(listOf("Phone", "Mac"), connections.map { it.name })
        assertEquals(listOf(listOf("todo", "goal_due"), listOf("todo")), connections.map { it.kinds })
        assertTrue(connections[0] is CalendarConnection.Subscription)
        assertTrue(connections[1] is CalendarConnection.Account)
        // An older server has no sync accounts: the list is only its subscription links.
        assertEquals(listOf("f1"), state.copy(syncAccounts = null).connections().map { it.id })
    }
}
