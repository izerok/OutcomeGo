package com.outcomego.features

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelSettingsLogicTest {
    private val models = listOf(
        InferenceModelOption(
            providerId = "anthropic",
            modelId = "claude-sonnet-4-5",
            name = "Claude Sonnet 4.5",
            reasoning = true,
            reasoningLevels = listOf("low", "medium", "high"),
            defaultReasoningLevel = "medium",
            recommended = true,
        ),
        InferenceModelOption(
            providerId = "anthropic",
            modelId = "claude-haiku-4-5",
            name = "Claude Haiku 4.5",
            reasoning = false,
            reasoningLevels = emptyList(),
            defaultReasoningLevel = "off",
            recommended = false,
        ),
    )

    private val catalog = ServerInferenceCatalog(
        inference = InferenceModelSelection(
            providerId = "anthropic",
            modelId = "claude-sonnet-4-5",
            reasoning = "high",
        ),
        providers = listOf(
            ProviderConnection(
                id = "anthropic",
                name = "Anthropic",
                connected = true,
                authMode = AuthMode.ApiKey,
            ),
            ProviderConnection(
                id = "openai",
                name = "OpenAI",
                connected = false,
                authMode = AuthMode.OAuth,
            ),
        ),
        models = models,
        modelProviderId = "anthropic",
    )

    @Test
    fun resolvesSavedSelectionAndTracksChangesLikeIosModelChoice() {
        val initial = resolveModelSettingsChoice(catalog)
        assertEquals("anthropic", initial.providerId)
        assertEquals("claude-sonnet-4-5", initial.modelId)
        assertEquals("high", initial.reasoning)
        assertFalse(isModelChoiceChanged(catalog.inference, initial, models.first()))

        val changedReasoning = initial.copy(reasoning = "low")
        assertTrue(isModelChoiceChanged(catalog.inference, changedReasoning, models.first()))

        val changedModel = initial.copy(modelId = "claude-haiku-4-5", reasoning = "off")
        assertTrue(isModelChoiceChanged(catalog.inference, changedModel, models.last()))
        assertEquals("off", effectiveReasoningLevel(changedModel, models.last()))
    }

    @Test
    fun fallsBackToRecommendedModelWhenSwitchingToAnotherProvider() {
        val openAiCatalog = catalog.copy(
            models = listOf(
                InferenceModelOption(
                    providerId = "openai",
                    modelId = "gpt-5",
                    name = "GPT-5",
                    reasoning = true,
                    reasoningLevels = listOf("low", "medium", "high", "xhigh"),
                    defaultReasoningLevel = "medium",
                    recommended = true,
                ),
            ),
            modelProviderId = "openai",
        )
        val switched = resolveModelSettingsChoice(openAiCatalog, requestedProviderId = "openai")
        assertEquals("openai", switched.providerId)
        assertEquals("gpt-5", switched.modelId)
        assertEquals("medium", switched.reasoning)
        assertTrue(isModelChoiceChanged(openAiCatalog.inference, switched, openAiCatalog.models.first()))
    }

    @Test
    fun formatsReasoningLabelsConnectionSummaryAndTestLatency() {
        assertEquals("关闭", reasoningLevelLabel("off", useChinese = true))
        assertEquals("最高", reasoningLevelLabel("xhigh", useChinese = true))
        assertEquals("Extra high", reasoningLevelLabel("xhigh", useChinese = false))

        val connectedKey = ProviderConnection(
            id = "anthropic",
            name = "Anthropic",
            connected = true,
            authMode = AuthMode.ApiKey,
        )
        val connectedOAuth = ProviderConnection(
            id = "openai",
            name = "OpenAI",
            connected = true,
            authMode = AuthMode.OAuth,
            authSource = "ChatGPT",
        )
        assertEquals("已通过 API 密钥连接", providerConnectionSummary(connectedKey, useChinese = true))
        assertEquals("已通过 ChatGPT 账号登录连接", providerConnectionSummary(connectedOAuth, useChinese = true))
        assertEquals("工作正常 · 响应耗时 1.2 秒", formatModelTestLatency(1240.0, useChinese = true))
        assertEquals("Working · replied in 1.2 s", formatModelTestLatency(1240.0, useChinese = false))
    }
}
