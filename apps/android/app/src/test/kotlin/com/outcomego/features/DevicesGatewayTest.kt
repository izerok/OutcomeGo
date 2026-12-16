package com.outcomego.features

import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.mobileJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class DevicesGatewayTest {
    private fun json(source: String): JsonObject = mobileJson.parseToJsonElement(source).jsonObject

    private class FakeApi(val answer: (HttpMethod, String, JsonObject?) -> JsonObject) : MobileFeatureApi {
        val calls = mutableListOf<Triple<HttpMethod, String, JsonObject?>>()
        override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject {
            calls += Triple(method, path, body)
            return answer(method, path, body)
        }
        override suspend fun upload(path: String, uri: String): JsonObject = error("unused")
    }

    private val payload = """
        {"center":{"label":"家庭中心","online":true,"platform":"server","botsRunning":3,
          "capabilities":["任务队列","记忆","虚拟桌面"]},
         "nodes":[{"machineId":"m1","label":"客厅 Windows","platform":"win32",
          "shellKind":"powershell","appVersion":"0.1.9","online":true,"enabled":true,
          "revoked":false,"capabilities":{"shell":true,"files":true,"browser":true,
          "desktopControl":false,"imessage":false,"contacts":false,"chromeImport":false},
          "lastSeenAt":"2026-12-16T04:00:00Z","currentTask":"删除下载目录旧文件",
          "queuedCount":2,"messages":"unavailable"}],
         "clients":[{"sessionId":"s1","label":"iPhone","platform":"ios","online":true,
          "lastSeenAt":null,"isCurrent":true}],
         "mismatches":[{"id":"x1","machineId":"m1","machineLabel":"客厅 Windows",
          "missingCapability":"imessage","humanLabel":"发送 iMessage",
          "alternatives":[{"machineId":"m2","label":"书房 Mac"}],
          "createdAt":"2026-12-16T04:01:00Z"}]}
    """.trimIndent()

    @Test
    fun parsesTheWholeDevicesPayload() = runBlocking {
        val api = FakeApi { _, _, _ -> json(payload) }
        val state = LiveFeatureGateway(api).loadDevices().getOrThrow()
        assertEquals(listOf("/api/v0/server-settings/devices"), api.calls.map { it.second })
        assertEquals("家庭中心", state.center?.label)
        assertEquals(3, state.center?.botsRunning)
        assertEquals(listOf("任务队列", "记忆", "虚拟桌面"), state.center?.capabilities)
        val node = state.nodes.single()
        assertEquals("win32", node.platform)
        assertEquals("powershell", node.shellKind)
        assertTrue(node.capabilities!!.shell)
        assertFalse(node.capabilities!!.imessage)
        assertEquals(
            listOf("shell", "files", "browser", "desktopControl", "imessage", "contacts", "chromeImport"),
            node.capabilities!!.entries.map { it.first },
        )
        assertEquals("删除下载目录旧文件", node.currentTask)
        assertEquals(2, node.queuedCount)
        assertTrue(state.clients.single().isCurrent)
        assertEquals("书房 Mac", state.mismatches.single().alternatives.single().label)
    }

    @Test
    fun missingAndMistypedFieldsDegradeInsteadOfFailing() = runBlocking {
        val api = FakeApi { _, _, _ ->
            json(
                """{"center":null,
                    "nodes":[{"machineId":"m1"},{"label":"no id"},
                      {"machineId":"m2","capabilities":null,"enabled":null,"queuedCount":-3,"messages":null}],
                    "clients":[{"sessionId":"s1"}],
                    "mismatches":[{"id":"x1","alternatives":[{"label":"no id"}]}]}""",
            )
        }
        val state = LiveFeatureGateway(api).loadDevices().getOrThrow()
        assertNull(state.center)
        assertEquals(listOf("m1", "m2"), state.nodes.map { it.machineId })
        assertEquals("m1", state.nodes.first().label)
        assertNull(state.nodes.first().capabilities)
        assertTrue(state.nodes.last().enabled)
        assertEquals(0, state.nodes.last().queuedCount)
        assertEquals("unavailable", state.nodes.last().messages)
        assertEquals("unknown", state.clients.single().platform)
        assertTrue(state.mismatches.single().alternatives.isEmpty())
    }

    @Test
    fun actionsUseTheContractRoutesAndEncodeIds() = runBlocking {
        val api = FakeApi { _, _, _ -> json("{}") }
        val gateway = LiveFeatureGateway(api)
        gateway.renameDeviceNode("a/b", "新名字").getOrThrow()
        gateway.setDeviceNodeEnabled("m1", true).getOrThrow()
        gateway.revokeDeviceNode("m1").getOrThrow()
        gateway.kickDeviceClient("s 1").getOrThrow()
        gateway.redispatchDeviceMismatch("x1", "m2").getOrThrow()
        gateway.dismissDeviceMismatch("x1").getOrThrow()
        assertEquals(
            listOf(
                HttpMethod.PATCH to "/api/v0/server-settings/machines/a%2Fb",
                HttpMethod.PATCH to "/api/v0/server-settings/machines/m1",
                HttpMethod.POST to "/api/v0/server-settings/machines/m1/revoke",
                HttpMethod.POST to "/api/v0/server-settings/devices/clients/s%201/kick",
                HttpMethod.POST to "/api/v0/server-settings/devices/mismatches/x1/redispatch",
                HttpMethod.POST to "/api/v0/server-settings/devices/mismatches/x1/dismiss",
            ),
            api.calls.map { it.first to it.second },
        )
        assertEquals("新名字", api.calls[0].third!!["label"]!!.jsonPrimitive.content)
        assertEquals("true", api.calls[1].third!!["enabled"]!!.jsonPrimitive.content)
        assertEquals("m2", api.calls[4].third!!["machineId"]!!.jsonPrimitive.content)
    }

    @Test
    fun capabilityAndLastActiveWording() {
        assertEquals("PowerShell", capabilityLabel("shell", "powershell", chinese = true))
        assertEquals("Shell", capabilityLabel("shell", "zsh", chinese = false))
        assertEquals("通讯录", capabilityLabel("contacts", null, chinese = true))
        assertEquals("Chrome import", capabilityLabel("chromeImport", null, chinese = false))
        val now = Instant.parse("2026-12-16T05:00:00Z")
        val text: (String, String) -> String = { english, _ -> english }
        assertEquals("Last active 30 minutes ago", lastActive("2026-12-16T04:30:00Z", false, text, now))
        assertEquals("No activity yet", lastActive(null, false, text, now))
        assertEquals("No activity yet", lastActive("not-a-date", false, text, now))
    }
}
