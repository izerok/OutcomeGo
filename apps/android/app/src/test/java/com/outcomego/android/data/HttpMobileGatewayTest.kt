package com.outcomego.android.data

import com.outcomego.features.RichMessageBlock
import com.outcomego.features.isSecretRequest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HttpMobileGatewayTest {

    @Test
    fun externalChatsAreNotListedOnMobile() {
        val bootstrap = Json.parseToJsonElement(
            """
            {"channels":[
              {"id":"1","kind":"bot_dm"},
              {"id":"2","kind":"external_dm","externalPlatform":"wechat"},
              {"id":"3","kind":"group"}
            ]}
            """.trimIndent(),
        ).jsonObject

        val ids = mobileVisibleChannels(bootstrap).map { (it["id"] as kotlinx.serialization.json.JsonPrimitive).content }
        assertEquals(listOf("1", "3"), ids)
    }

    @Test
    fun fallbackAlertsUseTheServerProjectionEvenWhenUnreadActivityIsNewer() {
        val channel = Json.parseToJsonElement(
            """
            {
              "unreadCount": 3,
              "notificationState": {
                "notificationCursor": "9007199254740995",
                "notifications": [
                  {"notificationSequence":"9007199254740994","title":"Group","body":"From an enabled bot"},
                  {"notificationSequence":"9007199254740993","title":"Group","body":"Older alert"}
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject

        assertEquals(
            ConversationNotificationState(
                cursor = 9007199254740995L,
                latestAlert = ConversationAlert(9007199254740994L, "Group", "From an enabled bot"),
            ),
            channel.getValue("notificationState").jsonObject.conversationNotificationState(),
        )
        val muted = Json.parseToJsonElement(
            """{"notificationCursor":"9007199254740995","notifications":[]}""",
        ).jsonObject
        assertEquals(ConversationNotificationState(9007199254740995L, null), muted.conversationNotificationState())
    }

    @Test
    fun botIdFromDirectKeyStripsTheServerBotPrefix() {
        val channel = Json.parseToJsonElement("""{"directKey":"bot:bot-123"}""").jsonObject

        assertEquals("bot-123", channel.botIdFromDirectKey())
    }

    @Test
    fun botIdFromDirectKeyFallsBackToTheFirstMember() {
        val channel = Json.parseToJsonElement("""{"members":[{"botId":"bot-456"}]}""").jsonObject

        assertEquals("bot-456", channel.botIdFromDirectKey())
    }

    @Test
    fun botDisplayNamePrefersProfileNameOverRoleTitle() {
        val bot = Json.parseToJsonElement("""{"name":"Research Bot","title":"Assistant"}""").jsonObject

        assertEquals("Research Bot", bot.botDisplayName())
    }

    @Test
    fun botDisplayNameFallsBackToRoleTitleWhenNameIsMissing() {
        val bot = Json.parseToJsonElement("""{"title":"Assistant"}""").jsonObject

        assertEquals("Assistant", bot.botDisplayName())
    }

    @Test
    fun workingChannelsComeFromActiveRunsAndExecutingTasks() {
        val bootstrap = Json.parseToJsonElement(
            """
            {
              "activeRuns": [
                {"channelId":"a","status":"running"},
                {"channelId":"b","status":"queued"},
                {"channelId":"c","status":"completed"},
                {"channelId":null,"status":"running"}
              ],
              "subagents": [
                {"parentChannelId":"d","status":"provisioning"},
                {"parentChannelId":"e","status":"waiting"},
                {"parentChannelId":"f","status":"failed"}
              ]
            }
            """.trimIndent(),
        ).jsonObject

        assertEquals(setOf("a", "b", "d"), workingChannelIds(bootstrap))
    }

    @Test
    fun workingChannelsAreEmptyWhenBootstrapHasNoActivity() {
        assertEquals(emptySet<String>(), workingChannelIds(Json.parseToJsonElement("{}").jsonObject))
    }

    private fun activity(json: String) =
        channelActivityFrom("c1", Json.parseToJsonElement(json).jsonObject)

    @Test
    fun activityIsNullWhenNothingRunsInTheChannel() {
        assertEquals(null, activity("""{"runs":[{"id":"r1","channelId":"other","status":"running"},{"id":"r2","channelId":"c1","status":"completed"}]}"""))
    }

    @Test
    fun activityDefaultsToThinkingForAnActiveRunWithoutItems() {
        assertEquals(ChannelActivity.Thinking, activity("""{"runs":[{"id":"r1","channelId":"c1","status":"queued"}]}"""))
    }

    @Test
    fun activityFollowsTheNewestUnfinishedItemOfTheRunningRun() {
        val state = """
            {
              "runs":[{"id":"r0","channelId":"c1","status":"queued"},{"id":"r1","channelId":"c1","status":"running"}],
              "runItems":[
                {"runId":"r1","kind":"reasoning","status":"completed","createdAt":"3","updatedAt":"3"},
                {"runId":"r1","kind":"tool","status":"completed","title":"Shell","createdAt":"2","updatedAt":"2"},
                {"runId":"r1","kind":"tool","status":"running","content":{"tool":"SendToUser"},"createdAt":"1","updatedAt":"1"},
                {"runId":"r0","kind":"command","status":"running","createdAt":"9","updatedAt":"9"}
              ]
            }
        """.trimIndent()
        assertEquals(ChannelActivity.Typing, activity(state))
    }

    @Test
    fun activityMapsKindsAndToolNames() {
        fun item(kind: String, tool: String = "") =
            """{"runs":[{"id":"r","channelId":"c1","status":"running"}],"runItems":[{"runId":"r","kind":"$kind","status":"running","title":"$tool","createdAt":"1","updatedAt":"1"}]}"""
        assertEquals(ChannelActivity.RunningCommands, activity(item("command")))
        assertEquals(ChannelActivity.DraftingFile, activity(item("file_change")))
        assertEquals(ChannelActivity.SearchingWeb, activity(item("tool", "WebSearch")))
        assertEquals(ChannelActivity.Working, activity(item("tool", "Unknown")))
        assertEquals(ChannelActivity.Thinking, activity(item("agent_message")))
    }

    @Test
    fun activityFallsBackToBackgroundTasks() {
        assertEquals(ChannelActivity.Background, activity("""{"runs":[],"subagents":[{"parentChannelId":"c1","status":"running"}]}"""))
        assertEquals(null, activity("""{"runs":[],"subagents":[{"parentChannelId":"c1","status":"waiting"}]}"""))
    }

    @Test
    fun channelRunsCarryOnlyActiveRunsOfTheChannel() {
        val state = Json.parseToJsonElement(
            """
            {"runs":[
              {"id":"r1","channelId":"c1","status":"running","origin":"user","createdAt":"2026-12-15T00:00:00Z"},
              {"id":"r2","channelId":"c1","status":"queued","origin":"group","routine":true,"createdAt":"2026-12-15T00:01:00Z"},
              {"id":"r3","channelId":"c1","status":"cancelled","origin":"user"},
              {"id":"r4","channelId":"other","status":"running","origin":"group"},
              {"id":"","channelId":"c1","status":"running","origin":"user"}
            ]}
            """.trimIndent(),
        ).jsonObject

        val runs = channelRunsFrom("c1", state)
        assertEquals(listOf("r1", "r2"), runs.map { it.id })
        assertEquals("group", runs[1].origin)
        // The server's routine-chain mark survives parsing.
        assertEquals(true, runs[1].routine)
        assertEquals(false, runs[0].routine)
        assertEquals("2026-12-15T00:00:00Z", runs[0].createdAt)
    }

    @Test
    fun parsesTopLevelSecretRequestFromLiveAndProjectedMetadata() {
        val liveMetadata = Json.parseToJsonElement(
            """
            {
              "type": "secret-request",
              "secret": {
                "label": "webhook 回调地址",
                "name": "WEBHOOK_URL",
                "description": "Copied from routine details"
              }
            }
            """.trimIndent(),
        ).jsonObject

        val liveRich = liveMetadata.parseRichMessage("msg-secret-1", "Secret requested: webhook 回调地址")!!
        assertTrue(liveRich.isSecretRequest)
        val liveBlock = liveRich.blocks.single() as RichMessageBlock.Secret
        assertEquals("webhook 回调地址", liveBlock.prompt)
        assertEquals("WEBHOOK_URL", liveBlock.name)
        assertEquals("bot", liveBlock.scope)
        assertEquals("Copied from routine details", liveBlock.description)
        assertEquals(null, liveRich.metadata["secretProvided"])

        val providedMetadata = Json.parseToJsonElement(
            """
            {
              "type": "secret-request",
              "secretRequest": {
                "label": "GitHub PAT",
                "connector": "github",
                "field": "token",
                "description": "Personal access token"
              },
              "secretProvided": true
            }
            """.trimIndent(),
        ).jsonObject

        val providedRich = providedMetadata.parseRichMessage("msg-secret-2", "Secret requested: GitHub PAT")!!
        assertTrue(providedRich.isSecretRequest)
        val providedBlock = providedRich.blocks.single() as RichMessageBlock.Secret
        assertEquals("GitHub PAT", providedBlock.prompt)
        assertEquals("github", providedBlock.connector)
        assertEquals("token", providedBlock.field)
        assertEquals("true", providedRich.metadata["secretProvided"])
    }
}
