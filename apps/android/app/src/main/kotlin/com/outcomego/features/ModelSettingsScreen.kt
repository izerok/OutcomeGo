@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.outcomego.features

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.ui.designsystem.SpatialGlassTextField
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import kotlinx.coroutines.launch
import java.util.Locale

internal data class ModelSettingsChoice(
    val providerId: String,
    val modelId: String,
    val reasoning: String,
)

internal sealed interface ModelTestUiState {
    data object Idle : ModelTestUiState
    data object Running : ModelTestUiState
    data class Passed(val latencyMs: Double) : ModelTestUiState
    data class Failed(val message: String) : ModelTestUiState
}

internal fun resolveModelSettingsChoice(
    catalog: ServerInferenceCatalog,
    requestedProviderId: String? = null,
): ModelSettingsChoice {
    val selectedProviderId = requestedProviderId?.takeIf(String::isNotBlank)
        ?: catalog.inference.providerId.takeIf(String::isNotBlank)
        ?: catalog.modelProviderId.takeIf(String::isNotBlank)
        ?: catalog.providers.firstOrNull { it.connected }?.id
        ?: catalog.providers.firstOrNull()?.id
        ?: ""
    val savedHere = catalog.inference.providerId == selectedProviderId
    val providerModels = catalog.models.filter { it.providerId == selectedProviderId }
        .ifEmpty { if (catalog.modelProviderId == selectedProviderId || catalog.modelProviderId.isBlank()) catalog.models else emptyList() }
    val matchedSaved = if (savedHere) providerModels.firstOrNull { it.modelId == catalog.inference.modelId } else null
    val chosenModel = matchedSaved
        ?: providerModels.firstOrNull { it.recommended }
        ?: providerModels.firstOrNull()
    val modelId = chosenModel?.modelId
        ?: if (savedHere) catalog.inference.modelId else ""
    val reasoning = when {
        savedHere && !catalog.inference.reasoning.isNullOrBlank() -> catalog.inference.reasoning
        chosenModel != null && chosenModel.reasoning -> chosenModel.defaultReasoningLevel.ifBlank {
            chosenModel.reasoningLevels.firstOrNull() ?: "medium"
        }
        else -> "off"
    }
    return ModelSettingsChoice(
        providerId = selectedProviderId,
        modelId = modelId,
        reasoning = reasoning,
    )
}

internal fun effectiveReasoningLevel(
    choice: ModelSettingsChoice,
    selectedModel: InferenceModelOption?,
): String {
    if (selectedModel == null || !selectedModel.reasoning) return "off"
    val levels = selectedModel.reasoningLevels
    if (levels.isEmpty()) return choice.reasoning.ifBlank { "off" }
    return if (choice.reasoning in levels) choice.reasoning
    else selectedModel.defaultReasoningLevel.takeIf { it in levels } ?: levels.first()
}

internal fun isModelChoiceChanged(
    saved: InferenceModelSelection,
    choice: ModelSettingsChoice,
    selectedModel: InferenceModelOption?,
): Boolean {
    if (choice.providerId.isBlank() || choice.modelId.isBlank()) return false
    if (saved.providerId != choice.providerId || saved.modelId != choice.modelId) return true
    if (selectedModel?.reasoning != true || selectedModel.reasoningLevels.isEmpty()) return false
    val savedReasoning = saved.reasoning?.takeIf(String::isNotBlank) ?: selectedModel.defaultReasoningLevel
    return effectiveReasoningLevel(choice, selectedModel) != savedReasoning
}

internal fun reasoningLevelLabel(level: String, useChinese: Boolean): String = when (level.lowercase(Locale.ROOT)) {
    "off", "none" -> if (useChinese) "关闭" else "Off"
    "minimal" -> if (useChinese) "最低" else "Minimal"
    "low" -> if (useChinese) "低" else "Low"
    "medium" -> if (useChinese) "中" else "Medium"
    "high" -> if (useChinese) "高" else "High"
    "xhigh" -> if (useChinese) "最高" else "Extra high"
    else -> level.replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString() }
}

internal fun formatModelTestLatency(latencyMs: Double, useChinese: Boolean): String {
    val seconds = (latencyMs / 1000.0).coerceAtLeast(0.1)
    val formatted = String.format(Locale.US, "%.1f", seconds)
    return if (useChinese) "工作正常 · 响应耗时 $formatted 秒" else "Working · replied in $formatted s"
}

internal fun providerConnectionSummary(provider: ProviderConnection, useChinese: Boolean): String {
    if (!provider.connected) return if (useChinese) "未连接" else "Not connected."
    val source = provider.authSource?.takeIf(String::isNotBlank)
    return when {
        provider.authMode == AuthMode.OAuth && source != null ->
            if (useChinese) "已通过 $source 账号登录连接" else "Connected with a sign-in from $source."
        provider.authMode == AuthMode.OAuth ->
            if (useChinese) "已通过账号登录连接" else "Connected with a sign-in."
        source != null ->
            if (useChinese) "已通过 $source 的 API 密钥连接" else "Connected with an API key from $source."
        else ->
            if (useChinese) "已通过 API 密钥连接" else "Connected with an API key."
    }
}

private enum class ModelSettingsBusy { LOAD, PROVIDER, CONNECT, DISCONNECT, REMOVE, SAVE }
private enum class ModelSignInMode { API_KEY, OAUTH_PENDING }

@Composable
fun ProviderSettingsScreen(
    state: FeatureLoadState<List<ProviderConnection>>,
    onRetry: () -> Unit,
    onBack: () -> Unit,
    language: AppSettings.Language,
    loadCatalog: suspend (String?) -> Result<ServerInferenceCatalog>,
    onConnectProvider: suspend (ProviderConnection, String?) -> Result<ProviderConnection>,
    onApplySelection: suspend (ProviderConnection, String, String?) -> Result<Unit>,
    onDisconnectProvider: suspend (String) -> Result<Unit>,
    onRemoveProvider: suspend (String) -> Result<Unit>,
    onTestModel: suspend () -> Result<InferenceTestResult>,
    loadPresets: suspend () -> Result<List<ProviderPreset>>,
    onAdd: suspend (ProviderPreset?, String, String, ProviderProtocol, String?) -> Result<String>,
    usagePeriod: com.outcomego.mobile.core.PersonalUsagePeriod = com.outcomego.mobile.core.PersonalUsagePeriod.LAST_30_DAYS,
    usageState: FeatureLoadState<com.outcomego.mobile.core.PersonalTokenUsageDetailsView>? = null,
    usageUnsupported: Boolean = false,
    onUsagePeriodChange: (com.outcomego.mobile.core.PersonalUsagePeriod) -> Unit = {},
    onUsageRefresh: () -> Unit = {},
    onOpenUsageDetails: () -> Unit = {},
) {
    val isChinese = language == AppSettings.Language.Chinese
    val text: (String, String) -> String = { en, zh -> if (isChinese) zh else en }
    val colors = SpatialTheme.colors
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val haptic = LocalAppHaptics.current

    var catalog by remember { mutableStateOf<ServerInferenceCatalog?>(null) }
    var choice by remember { mutableStateOf(ModelSettingsChoice("", "", "medium")) }
    var busy by remember { mutableStateOf<ModelSettingsBusy?>(ModelSettingsBusy.LOAD) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var testState by remember { mutableStateOf<ModelTestUiState>(ModelTestUiState.Idle) }

    var signInMode by remember { mutableStateOf<ModelSignInMode?>(null) }
    var apiKeyInput by remember { mutableStateOf("") }
    var showingApiKey by remember { mutableStateOf(false) }
    var oauthNotices by remember { mutableStateOf<List<ProviderAuthNotice>>(emptyList()) }
    var oauthUrl by remember { mutableStateOf<String?>(null) }

    var pickingProvider by remember { mutableStateOf(false) }
    var pickingModel by remember { mutableStateOf(false) }
    var pickingReasoning by remember { mutableStateOf(false) }
    var addingProvider by remember { mutableStateOf(false) }
    var confirmingDisconnect by remember { mutableStateOf(false) }
    var confirmingRemove by remember { mutableStateOf(false) }

    suspend fun reloadCatalog(requestedProviderId: String? = null, busyKind: ModelSettingsBusy = ModelSettingsBusy.LOAD) {
        busy = busyKind
        errorMessage = null
        loadCatalog(requestedProviderId).fold(
            onSuccess = { loaded ->
                catalog = loaded
                choice = resolveModelSettingsChoice(loaded, requestedProviderId)
            },
            onFailure = { err ->
                // Fall back to preloaded provider list if full catalog endpoint is unavailable.
                val fallbackProviders = (state as? FeatureLoadState.Ready)?.value.orEmpty()
                if (catalog == null && fallbackProviders.isNotEmpty()) {
                    val active = fallbackProviders.firstOrNull { it.connected } ?: fallbackProviders.first()
                    val fallbackCatalog = ServerInferenceCatalog(
                        inference = InferenceModelSelection(
                            providerId = active.id,
                            modelId = active.selectedModel.orEmpty(),
                            reasoning = active.selectedReasoning,
                        ),
                        providers = fallbackProviders,
                        models = active.models.map {
                            InferenceModelOption(
                                providerId = active.id,
                                modelId = it,
                                name = it,
                                reasoning = active.reasoningLevels.isNotEmpty(),
                                reasoningLevels = active.reasoningLevels,
                                defaultReasoningLevel = active.selectedReasoning ?: active.reasoningLevels.firstOrNull() ?: "off",
                            )
                        },
                        modelProviderId = active.id,
                    )
                    catalog = fallbackCatalog
                    choice = resolveModelSettingsChoice(fallbackCatalog, requestedProviderId)
                } else {
                    errorMessage = err.message ?: text("Could not load model settings.", "无法加载模型设置。")
                }
            },
        )
        busy = null
    }

    LaunchedEffect(Unit) {
        reloadCatalog(requestedProviderId = null, busyKind = ModelSettingsBusy.LOAD)
    }

    val currentCatalog = catalog
    val providers = currentCatalog?.providers.orEmpty()
    val provider = providers.firstOrNull { it.id == choice.providerId }
    val providerModels = remember(currentCatalog, choice.providerId) {
        val all = currentCatalog?.models.orEmpty()
        all.filter { it.providerId == choice.providerId }
            .ifEmpty { if (currentCatalog?.modelProviderId == choice.providerId || currentCatalog?.modelProviderId.isNullOrBlank()) all else emptyList() }
    }
    val selectedModel = providerModels.firstOrNull { it.modelId == choice.modelId }
    val reasoningLevels = selectedModel?.reasoningLevels.orEmpty()
    val effectiveReasoning = effectiveReasoningLevel(choice, selectedModel)
    val savedSelection = currentCatalog?.inference
    val hasSavedModel = savedSelection != null && savedSelection.providerId.isNotBlank() && savedSelection.modelId.isNotBlank()
    val changed = currentCatalog != null && isModelChoiceChanged(currentCatalog.inference, choice, selectedModel)
    val isBusy = busy != null || testState == ModelTestUiState.Running
    val isSigningIn = signInMode != null

    fun selectProvider(nextId: String) {
        if (nextId == choice.providerId && currentCatalog != null) return
        signInMode = null
        apiKeyInput = ""
        showingApiKey = false
        oauthNotices = emptyList()
        oauthUrl = null
        testState = ModelTestUiState.Idle
        scope.launch { reloadCatalog(requestedProviderId = nextId, busyKind = ModelSettingsBusy.PROVIDER) }
    }

    fun selectModel(model: InferenceModelOption) {
        val nextReasoning = when {
            !model.reasoning -> "off"
            choice.reasoning in model.reasoningLevels -> choice.reasoning
            else -> model.defaultReasoningLevel.ifBlank { model.reasoningLevels.firstOrNull() ?: "medium" }
        }
        choice = choice.copy(modelId = model.modelId, reasoning = nextReasoning)
        testState = ModelTestUiState.Idle
    }

    fun submitApiKey() {
        val target = provider ?: return
        val key = apiKeyInput.trim()
        if (key.isEmpty() || isBusy) return
        scope.launch {
            busy = ModelSettingsBusy.CONNECT
            errorMessage = null
            testState = ModelTestUiState.Idle
            onConnectProvider(target.copy(apiKeySaved = true), key).fold(
                onSuccess = {
                    apiKeyInput = ""
                    showingApiKey = false
                    signInMode = null
                    haptic.play(HapticEffect.Success)
                    reloadCatalog(requestedProviderId = target.id, busyKind = ModelSettingsBusy.PROVIDER)
                },
                onFailure = { err ->
                    errorMessage = err.message ?: text("The provider did not accept that key.", "服务商未接受该密钥，请检查后重试。")
                    haptic.play(HapticEffect.Error)
                    busy = null
                },
            )
        }
    }

    fun startOAuthConnect() {
        val target = provider ?: return
        if (isBusy) return
        scope.launch {
            busy = ModelSettingsBusy.CONNECT
            errorMessage = null
            testState = ModelTestUiState.Idle
            onConnectProvider(target, null).fold(
                onSuccess = { result ->
                    oauthNotices = result.authNotices
                    oauthUrl = result.authorizationUrl
                    signInMode = ModelSignInMode.OAUTH_PENDING
                    busy = null
                },
                onFailure = { err ->
                    errorMessage = err.message ?: text("Could not start sign-in.", "无法发起登录连接。")
                    haptic.play(HapticEffect.Error)
                    busy = null
                },
            )
        }
    }

    FeaturePage(text("AI model", "AI 模型"), onBack = onBack, settingsStyle = true) {
        if (currentCatalog == null && busy == ModelSettingsBusy.LOAD) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = colors.accent)
            }
        } else if (currentCatalog == null && errorMessage != null) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(SpatialSpacing.lg),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(errorMessage.orEmpty(), color = colors.danger, style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.height(12.dp))
                ModelCapsuleButton(
                    label = text("Try again", "重试"),
                    primary = true,
                    onClick = {
                        onRetry()
                        scope.launch { reloadCatalog(null, ModelSettingsBusy.LOAD) }
                    },
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(14.dp),
                contentPadding = PaddingValues(top = 8.dp, bottom = 32.dp),
            ) {
                // Section 0: Personal Token Usage Summary Card (aligned with iOS PersonalTokenUsageCardSection)
                if (usageState != null) {
                    item(key = "usage-card") {
                        PersonalTokenUsageCard(
                            period = usagePeriod,
                            state = usageState,
                            unsupported = usageUnsupported,
                            language = language,
                            onPeriodChange = onUsagePeriodChange,
                            onRefresh = onUsageRefresh,
                            onViewDetails = onOpenUsageDetails,
                        )
                    }
                }

                // Section 1: Provider Picker & Connection Status (aligned with iOS ModelSettingsForm Section 1)
                item(key = "provider-section") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        SettingsGroup {
                            // Row 1: Provider selector
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 56.dp)
                                    .clickable(enabled = !isBusy && !isSigningIn) {
                                        haptic.play(HapticEffect.Light)
                                        pickingProvider = true
                                    }
                                    .padding(horizontal = 18.dp, vertical = 14.dp)
                                    .testTag("model-provider-picker"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = text("Provider", "服务商"),
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textPrimary,
                                )
                                Spacer(Modifier.weight(1f))
                                if (provider != null) {
                                    ProviderIcon(provider.icon, 20.dp)
                                }
                                Text(
                                    text = provider?.let {
                                        if (it.isPoweredByPi) "${it.name} (Pi Agent)" else it.name
                                    } ?: text("Choose a provider", "选择服务商"),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Icon(
                                    imageVector = Icons.Default.UnfoldMore,
                                    contentDescription = null,
                                    tint = colors.textTertiary,
                                    modifier = Modifier.size(18.dp),
                                )
                            }

                            SettingsDivider()

                            // Row 2: Selected provider connection status & action capsule
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                ProviderIcon(provider?.icon, 30.dp)
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = text("Connection", "连接状态"),
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                    )
                                    Text(
                                        text = provider?.let { providerConnectionSummary(it, isChinese) }
                                            ?: text("Not connected.", "未连接"),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (provider?.connected == true) MaterialTheme.colorScheme.tertiary else colors.textSecondary,
                                    )
                                    if (provider?.isPoweredByPi == true) {
                                        Text(
                                            text = text(
                                                "Provided by the built-in Pi Agent, not OutcomeGo.",
                                                "此订阅登录与调用能力由内置 Pi Agent 提供，并非 OutcomeGo 官方服务。",
                                            ),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = colors.textTertiary,
                                        )
                                    }
                                }
                                when {
                                    busy in setOf(
                                        ModelSettingsBusy.CONNECT,
                                        ModelSettingsBusy.PROVIDER,
                                        ModelSettingsBusy.DISCONNECT,
                                        ModelSettingsBusy.REMOVE,
                                    ) -> {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(20.dp),
                                            strokeWidth = 2.dp,
                                            color = colors.accent,
                                        )
                                    }
                                    provider?.connected == true -> {
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            if (provider.custom) {
                                                ModelCapsuleButton(
                                                    label = text("Remove", "移除"),
                                                    primary = false,
                                                    enabled = !isBusy && !isSigningIn,
                                                    onClick = { confirmingRemove = true },
                                                    modifier = Modifier.testTag("model-remove"),
                                                )
                                            }
                                            ModelCapsuleButton(
                                                label = text("Disconnect", "断开连接"),
                                                primary = false,
                                                enabled = !isBusy && !isSigningIn,
                                                onClick = { confirmingDisconnect = true },
                                                modifier = Modifier.testTag("model-disconnect"),
                                            )
                                        }
                                    }
                                    provider != null -> {
                                        ModelCapsuleButton(
                                            label = if (provider.authMode == AuthMode.OAuth) {
                                                text("Sign in", "登录连接")
                                            } else {
                                                text("Connect", "输入密钥")
                                            },
                                            primary = true,
                                            enabled = !isBusy && !isSigningIn,
                                            onClick = {
                                                errorMessage = null
                                                if (provider.authMode == AuthMode.OAuth) {
                                                    startOAuthConnect()
                                                } else {
                                                    signInMode = ModelSignInMode.API_KEY
                                                }
                                            },
                                            modifier = Modifier.testTag("model-connect"),
                                        )
                                    }
                                }
                            }
                        }
                        ModelSettingsFooter(
                            text(
                                "Choose the AI provider and model for all bots on this server. Sign-ins and keys stay on your server.",
                                "选择此服务器上所有 Bot 使用的 AI 服务商和模型。登录凭据和密钥仅保存在你的服务器上。",
                            ),
                        )
                    }
                }

                // Conditional Section 1.5: Sign-in / API Key entry card (aligned with iOS `if setup.signingIn`)
                item(key = "sign-in-section") {
                    AnimatedVisibility(
                        visible = signInMode != null && provider != null && !provider.connected,
                        enter = fadeIn() + expandVertically(),
                        exit = fadeOut() + shrinkVertically(),
                    ) {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            SettingsSectionTitle(text("Sign-in", "连接认证"))
                            SettingsGroup {
                                Column(
                                    modifier = Modifier.padding(16.dp),
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    if (provider?.isPoweredByPi == true) {
                                        Text(
                                            text = text(
                                                "This sign-in and model access is provided by the built-in Pi Agent, not OutcomeGo.",
                                                "此登录与模型访问能力由内置 Pi Agent 提供，并非 OutcomeGo 官方服务。",
                                            ),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.textSecondary,
                                        )
                                    }
                                    val notices = (oauthNotices + provider?.authNotices.orEmpty()).distinct()
                                    notices.forEach { notice ->
                                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                            Text(
                                                text = notice.message,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.textSecondary,
                                            )
                                            notice.links.forEach { link ->
                                                Row(
                                                    modifier = Modifier.clickable { uriHandler.openUri(link.url) },
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                                        contentDescription = null,
                                                        tint = colors.accent,
                                                        modifier = Modifier.size(14.dp),
                                                    )
                                                    Text(
                                                        text = link.label,
                                                        style = MaterialTheme.typography.labelMedium,
                                                        color = colors.accent,
                                                    )
                                                }
                                            }
                                        }
                                    }

                                    when (signInMode) {
                                        ModelSignInMode.API_KEY -> {
                                            SpatialGlassTextField(
                                                value = apiKeyInput,
                                                onValueChange = { apiKeyInput = it },
                                                label = text("Paste your API key", "粘贴你的 API 密钥"),
                                                enabled = busy != ModelSettingsBusy.CONNECT,
                                                singleLine = true,
                                                visualTransformation = if (showingApiKey) VisualTransformation.None else PasswordVisualTransformation(),
                                                keyboardOptions = KeyboardOptions(
                                                    keyboardType = KeyboardType.Password,
                                                    imeAction = ImeAction.Done,
                                                ),
                                                keyboardActions = KeyboardActions(onDone = { submitApiKey() }),
                                                trailingIcon = {
                                                    IconButton(onClick = { showingApiKey = !showingApiKey }) {
                                                        Icon(
                                                            imageVector = if (showingApiKey) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                                            contentDescription = null,
                                                            tint = colors.textSecondary,
                                                        )
                                                    }
                                                },
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .testTag("model-api-key-field"),
                                            )
                                            Row(
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                ModelCapsuleButton(
                                                    label = if (busy == ModelSettingsBusy.CONNECT) {
                                                        text("Checking…", "正在检查密钥…")
                                                    } else {
                                                        text("Continue", "继续")
                                                    },
                                                    primary = true,
                                                    loading = busy == ModelSettingsBusy.CONNECT,
                                                    enabled = apiKeyInput.isNotBlank() && busy != ModelSettingsBusy.CONNECT,
                                                    onClick = { submitApiKey() },
                                                    modifier = Modifier.testTag("model-api-key-continue"),
                                                )
                                                ModelCapsuleButton(
                                                    label = text("Cancel", "取消"),
                                                    primary = false,
                                                    enabled = busy != ModelSettingsBusy.CONNECT,
                                                    onClick = {
                                                        signInMode = null
                                                        apiKeyInput = ""
                                                        errorMessage = null
                                                    },
                                                )
                                            }
                                        }
                                        ModelSignInMode.OAUTH_PENDING -> {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                CircularProgressIndicator(
                                                    modifier = Modifier.size(16.dp),
                                                    strokeWidth = 2.dp,
                                                    color = colors.accent,
                                                )
                                                Text(
                                                    text = text(
                                                        "Finish signing in on the provider's page, then refresh status.",
                                                        "请在浏览器中完成服务商登录，完成后点击刷新状态。",
                                                    ),
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = colors.textSecondary,
                                                )
                                            }
                                            Row(
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                oauthUrl?.let { url ->
                                                    ModelCapsuleButton(
                                                        label = text("Open sign-in", "打开登录页"),
                                                        primary = true,
                                                        onClick = { uriHandler.openUri(url) },
                                                    )
                                                }
                                                ModelCapsuleButton(
                                                    label = text("Refresh", "刷新状态"),
                                                    primary = oauthUrl == null,
                                                    enabled = !isBusy,
                                                    onClick = {
                                                        val targetId = provider?.id ?: return@ModelCapsuleButton
                                                        scope.launch {
                                                            reloadCatalog(targetId, ModelSettingsBusy.PROVIDER)
                                                            if (catalog?.providers?.firstOrNull { it.id == targetId }?.connected == true) {
                                                                signInMode = null
                                                                oauthUrl = null
                                                                oauthNotices = emptyList()
                                                            }
                                                        }
                                                    },
                                                )
                                                ModelCapsuleButton(
                                                    label = text("Cancel", "取消"),
                                                    primary = false,
                                                    onClick = {
                                                        signInMode = null
                                                        oauthUrl = null
                                                        oauthNotices = emptyList()
                                                    },
                                                )
                                            }
                                        }
                                        null -> Unit
                                    }
                                }
                            }
                        }
                    }
                }

                // Section 2: Model & Reasoning Effort (aligned with iOS ModelSettingsForm Section 2)
                item(key = "model-and-reasoning-section") {
                    val modelEnabled = !isBusy && provider?.connected == true && providerModels.isNotEmpty()
                    val reasoningEnabled = !isBusy && provider?.connected == true && selectedModel?.reasoning == true && reasoningLevels.isNotEmpty()
                    val isRecommended = selectedModel != null && selectedModel.modelId == currentCatalog?.recommendedModel?.modelId
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        SettingsGroup {
                            // Row 1: Model selector
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 58.dp)
                                    .clickable(enabled = modelEnabled) {
                                        haptic.play(HapticEffect.Light)
                                        pickingModel = true
                                    }
                                    .alpha(if (modelEnabled) 1f else 0.55f)
                                    .padding(horizontal = 18.dp, vertical = 12.dp)
                                    .testTag("model-model-picker"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f, fill = false),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = text("Model", "模型"),
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                    )
                                    val modelSubtitle = when {
                                        provider?.connected != true -> text("Connect provider first", "请先连接服务商")
                                        providerModels.isEmpty() -> text("No models available", "暂无可用模型")
                                        providerModels.size > 12 -> text("Search ${providerModels.size} models", "搜索 ${providerModels.size} 个模型")
                                        isRecommended -> text("Recommended", "推荐")
                                        else -> text("${providerModels.size} models", "共 ${providerModels.size} 个模型")
                                    }
                                    Text(
                                        text = modelSubtitle,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.textSecondary,
                                    )
                                }
                                Spacer(Modifier.weight(1f))
                                Text(
                                    text = selectedModel?.name
                                        ?: choice.modelId.takeIf(String::isNotBlank)
                                        ?: text("No models available", "暂无可用模型"),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1.2f, fill = false),
                                )
                                if (providerModels.isNotEmpty()) {
                                    Icon(
                                        imageVector = if (providerModels.size > 12) Icons.Default.Search else Icons.Default.UnfoldMore,
                                        contentDescription = null,
                                        tint = colors.textTertiary,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }

                            SettingsDivider()

                            // Row 2: Reasoning effort selector
                            Box {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 56.dp)
                                        .clickable(enabled = reasoningEnabled) {
                                            haptic.play(HapticEffect.Light)
                                            pickingReasoning = true
                                        }
                                        .alpha(if (reasoningEnabled) 1f else 0.55f)
                                        .padding(horizontal = 18.dp, vertical = 14.dp)
                                        .testTag("model-reasoning-picker"),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = text("Reasoning effort", "推理强度"),
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                    )
                                    Spacer(Modifier.weight(1f))
                                    val reasoningText = when {
                                        selectedModel?.reasoning == true && reasoningLevels.isEmpty() ->
                                            text("Provider default", "服务商默认")
                                        else -> reasoningLevelLabel(effectiveReasoning, isChinese)
                                    }
                                    Text(
                                        text = reasoningText,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = colors.textSecondary,
                                    )
                                    if (reasoningEnabled) {
                                        Icon(
                                            imageVector = Icons.Default.UnfoldMore,
                                            contentDescription = null,
                                            tint = colors.textTertiary,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                                DropdownMenu(
                                    expanded = pickingReasoning,
                                    onDismissRequest = { pickingReasoning = false },
                                    containerColor = colors.glassOverlay,
                                ) {
                                    reasoningLevels.forEach { level ->
                                        val selected = level == effectiveReasoning
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = reasoningLevelLabel(level, isChinese),
                                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                                    color = if (selected) colors.accent else colors.textPrimary,
                                                )
                                            },
                                            trailingIcon = {
                                                if (selected) {
                                                    Icon(
                                                        imageVector = Icons.Default.Check,
                                                        contentDescription = null,
                                                        tint = colors.accent,
                                                        modifier = Modifier.size(18.dp),
                                                    )
                                                }
                                            },
                                            onClick = {
                                                pickingReasoning = false
                                                choice = choice.copy(reasoning = level)
                                                testState = ModelTestUiState.Idle
                                            },
                                        )
                                    }
                                }
                            }
                        }

                        val modelFooter = provider?.modelMessage?.takeIf(String::isNotBlank)
                            ?: when {
                                selectedModel?.reasoning == true && reasoningLevels.isEmpty() -> text(
                                    "Used for every bot's work and background tasks. This model manages reasoning automatically.",
                                    "用于每个 Bot 的日常工作和后台任务。该模型会自动管理推理强度。",
                                )
                                selectedModel?.reasoning == true -> text(
                                    "Used for every bot's work and background tasks. Higher effort is slower but more careful.",
                                    "用于每个 Bot 的日常工作和后台任务。推理强度越高，思考越仔细但响应越慢。",
                                )
                                else -> text(
                                    "Used for every bot's work and background tasks.",
                                    "用于每个 Bot 的日常工作和后台任务。",
                                )
                            }
                        ModelSettingsFooter(modelFooter)
                    }
                }

                // Section 3: In Use Status + Test & Apply (aligned with iOS ModelSettingsForm Section 3)
                item(key = "apply-and-test-section") {
                    SettingsGroup {
                        // Status / In Use line
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 18.dp, vertical = 14.dp)
                                .testTag("model-status-line"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            when (val currentTest = testState) {
                                ModelTestUiState.Running -> {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                        color = colors.accent,
                                    )
                                    Text(
                                        text = text("Testing the model…", "正在测试模型…"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = colors.textSecondary,
                                    )
                                }
                                is ModelTestUiState.Passed -> {
                                    Icon(
                                        imageVector = Icons.Default.CheckCircle,
                                        contentDescription = null,
                                        tint = colors.success,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = formatModelTestLatency(currentTest.latencyMs, isChinese),
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                    )
                                }
                                is ModelTestUiState.Failed -> {
                                    Icon(
                                        imageVector = Icons.Filled.Error,
                                        contentDescription = null,
                                        tint = colors.danger,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = currentTest.message,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.danger,
                                    )
                                }
                                ModelTestUiState.Idle -> {
                                    val activeSaved = savedSelection?.takeIf { hasSavedModel }
                                    if (activeSaved != null) {
                                        val savedProviderName = providers.firstOrNull { it.id == activeSaved.providerId }?.name
                                            ?: activeSaved.providerId
                                        Text(
                                            text = text("In use", "当前生效"),
                                            style = MaterialTheme.typography.bodyLarge,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.textPrimary,
                                        )
                                        Spacer(Modifier.weight(1f))
                                        Text(
                                            text = "$savedProviderName · ${activeSaved.modelId}",
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.textSecondary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1.5f, fill = false),
                                        )
                                    } else {
                                        Text(
                                            text = text(
                                                "No model chosen yet. Bots can't reply until you choose one.",
                                                "尚未选择模型，选择前 Bot 无法回复。",
                                            ),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.textSecondary,
                                        )
                                    }
                                }
                            }
                        }

                        SettingsDivider()

                        // Side-by-side Test & Apply capsule buttons
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            ModelCapsuleButton(
                                label = text("Test", "测试"),
                                primary = false,
                                enabled = !changed && hasSavedModel && !isBusy,
                                onClick = {
                                    scope.launch {
                                        errorMessage = null
                                        testState = ModelTestUiState.Running
                                        onTestModel().fold(
                                            onSuccess = { outcome ->
                                                when (outcome) {
                                                    is InferenceTestResult.Passed -> {
                                                        testState = ModelTestUiState.Passed(outcome.latencyMs)
                                                        haptic.play(HapticEffect.Success)
                                                    }
                                                    is InferenceTestResult.Failed -> {
                                                        testState = ModelTestUiState.Failed(outcome.error)
                                                        haptic.play(HapticEffect.Error)
                                                    }
                                                }
                                            },
                                            onFailure = { err ->
                                                testState = ModelTestUiState.Failed(
                                                    err.message ?: text("Model test failed.", "模型测试失败。"),
                                                )
                                                haptic.play(HapticEffect.Error)
                                            },
                                        )
                                    }
                                },
                                modifier = Modifier.weight(1f).testTag("model-test"),
                            )
                            ModelCapsuleButton(
                                label = if (busy == ModelSettingsBusy.SAVE) text("Saving…", "保存中…") else text("Apply", "应用"),
                                primary = true,
                                loading = busy == ModelSettingsBusy.SAVE,
                                enabled = changed && provider?.connected == true && choice.modelId.isNotBlank() && !isBusy,
                                onClick = {
                                    val target = provider ?: return@ModelCapsuleButton
                                    scope.launch {
                                        busy = ModelSettingsBusy.SAVE
                                        errorMessage = null
                                        testState = ModelTestUiState.Idle
                                        val reasoningArg = if (selectedModel?.reasoning == true && reasoningLevels.isNotEmpty()) {
                                            effectiveReasoning
                                        } else {
                                            null
                                        }
                                        onApplySelection(target, choice.modelId, reasoningArg).fold(
                                            onSuccess = {
                                                haptic.play(HapticEffect.Success)
                                                reloadCatalog(target.id, ModelSettingsBusy.SAVE)
                                            },
                                            onFailure = { err ->
                                                errorMessage = err.message ?: text("Could not save model selection.", "无法保存模型设置。")
                                                haptic.play(HapticEffect.Error)
                                                busy = null
                                            },
                                        )
                                    }
                                },
                                modifier = Modifier.weight(1f).testTag("model-apply"),
                            )
                        }
                    }
                }

                // Inline error notice (aligned with iOS `if let error = setup.error`)
                if (!errorMessage.isNullOrBlank()) {
                    item(key = "error-section") {
                        SettingsGroup {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(16.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.Error,
                                    contentDescription = null,
                                    tint = colors.danger,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = errorMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.danger,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }
        }

        // Provider picker bottom sheet (with "+ Add provider" at bottom, matching iOS Menu)
        if (pickingProvider) {
            ProviderPickerBottomSheet(
                providers = providers,
                selectedId = choice.providerId,
                text = text,
                onSelect = { selected ->
                    pickingProvider = false
                    selectProvider(selected.id)
                },
                onAddProvider = {
                    pickingProvider = false
                    addingProvider = true
                },
                onDismiss = { pickingProvider = false },
            )
        }

        // Searchable model picker bottom sheet (matching iOS ModelSearchSheet)
        if (pickingModel) {
            ModelSearchBottomSheet(
                models = providerModels,
                selectedModelId = choice.modelId,
                recommendedModelId = currentCatalog?.recommendedModel?.modelId,
                text = text,
                onSelect = { model ->
                    pickingModel = false
                    selectModel(model)
                },
                onDismiss = { pickingModel = false },
            )
        }

        // Disconnect confirmation dialog
        if (confirmingDisconnect && provider != null) {
            val isInUse = savedSelection?.providerId == provider.id && hasSavedModel
            AlertDialog(
                onDismissRequest = { confirmingDisconnect = false },
                containerColor = colors.glassOverlay,
                title = { Text(text("Disconnect ${provider.name}?", "断开 ${provider.name}？")) },
                text = {
                    Text(
                        if (isInUse) {
                            text(
                                "Your bots use this provider. They can't reply until you connect a model again.",
                                "你的 Bot 正在使用此服务商。在重新连接模型之前，它们将无法回复。",
                            )
                        } else {
                            text("You can connect it again at any time.", "你随时可以重新连接该服务商。")
                        },
                    )
                },
                confirmButton = {
                    TextButton(onClick = {
                        confirmingDisconnect = false
                        val targetId = provider.id
                        scope.launch {
                            busy = ModelSettingsBusy.DISCONNECT
                            errorMessage = null
                            testState = ModelTestUiState.Idle
                            onDisconnectProvider(targetId).fold(
                                onSuccess = { reloadCatalog(targetId, ModelSettingsBusy.DISCONNECT) },
                                onFailure = { err ->
                                    errorMessage = err.message ?: text("Could not disconnect this provider.", "无法断开此服务商。")
                                    busy = null
                                },
                            )
                        }
                    }) {
                        Text(text("Disconnect", "断开连接"), color = colors.danger)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { confirmingDisconnect = false }) { Text(text("Cancel", "取消")) }
                },
            )
        }

        // Remove custom provider confirmation dialog
        if (confirmingRemove && provider != null && provider.custom) {
            val isInUse = savedSelection?.providerId == provider.id && hasSavedModel
            AlertDialog(
                onDismissRequest = { confirmingRemove = false },
                containerColor = colors.glassOverlay,
                title = { Text(text("Remove ${provider.name}?", "移除 ${provider.name}？")) },
                text = {
                    Text(
                        if (isInUse) {
                            text(
                                "Your bots use this provider. They can't reply until you choose another model.",
                                "你的 Bot 正在使用此服务商。在选择其他模型之前，它们将无法回复。",
                            )
                        } else {
                            text(
                                "Its address and key are deleted from your server.",
                                "它的地址和密钥会从你的服务器上删除。",
                            )
                        },
                    )
                },
                confirmButton = {
                    TextButton(onClick = {
                        confirmingRemove = false
                        val targetId = provider.id
                        scope.launch {
                            busy = ModelSettingsBusy.REMOVE
                            errorMessage = null
                            testState = ModelTestUiState.Idle
                            onRemoveProvider(targetId).fold(
                                onSuccess = { reloadCatalog(null, ModelSettingsBusy.REMOVE) },
                                onFailure = { err ->
                                    errorMessage = err.message ?: text("Could not remove this provider.", "无法移除此服务商。")
                                    busy = null
                                },
                            )
                        }
                    }) {
                        Text(text("Remove", "移除"), color = colors.danger)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { confirmingRemove = false }) { Text(text("Cancel", "取消")) }
                },
            )
        }

        // Add provider sheet (reuses AddProviderSheet and selects the newly added provider on success)
        if (addingProvider) {
            AddProviderSheet(
                text = text,
                loadPresets = loadPresets,
                onAdd = { preset, name, baseUrl, protocol, apiKey ->
                    onAdd(preset, name, baseUrl, protocol, apiKey).onSuccess { newProviderId ->
                        signInMode = null
                        testState = ModelTestUiState.Idle
                        scope.launch { reloadCatalog(newProviderId, ModelSettingsBusy.PROVIDER) }
                    }
                },
                onDismiss = { addingProvider = false },
            )
        }
    }
}

@Composable
private fun ModelSettingsFooter(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp, lineHeight = 18.sp),
        color = SpatialTheme.colors.textSecondary,
        modifier = Modifier.padding(horizontal = 14.dp),
    )
}

/** Compact iOS-style capsule button (matching iOS `ModelCapsuleButtonStyle`). */
@Composable
private fun ModelCapsuleButton(
    label: String,
    primary: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
) {
    val colors = SpatialTheme.colors
    val filled = primary && enabled
    val bg = when {
        filled && colors.isDark -> Color.White
        filled -> Color(0xFF141416)
        else -> colors.codeSurface
    }
    val fg = when {
        filled && colors.isDark -> Color(0xFF141416)
        filled -> Color.White
        else -> colors.textPrimary
    }
    Box(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(CircleShape)
            .background(bg)
            .alpha(if (enabled) 1f else 0.48f)
            .clickable(enabled = enabled && !loading, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 2.dp,
                    color = fg,
                )
            }
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.Medium,
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ProviderPickerBottomSheet(
    providers: List<ProviderConnection>,
    selectedId: String,
    text: (String, String) -> String,
    onSelect: (ProviderConnection) -> Unit,
    onAddProvider: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = text("Choose a provider", "选择服务商"),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
            )
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                items(providers, key = { it.id }) { candidate ->
                    val selected = candidate.id == selectedId
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (selected) colors.accent.copy(alpha = 0.10f) else Color.Transparent)
                            .clickable { onSelect(candidate) }
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ProviderIcon(candidate.icon, 24.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = if (candidate.isPoweredByPi) "${candidate.name} (Pi Agent)" else candidate.name,
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    color = colors.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (candidate.connected) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Box(
                                        Modifier
                                            .size(6.dp)
                                            .clip(CircleShape)
                                            .background(MaterialTheme.colorScheme.tertiary),
                                    )
                                    Text(
                                        text = text("Connected", "已连接"),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.tertiary,
                                    )
                                }
                            }
                        }
                        if (selected) {
                            Icon(
                                imageVector = Icons.Default.Check,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
                item(key = "add-provider-divider") {
                    Box(Modifier.padding(vertical = 8.dp)) { SettingsDivider() }
                }
                item(key = "add-provider-row") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .clickable(onClick = onAddProvider)
                            .padding(horizontal = 14.dp, vertical = 13.dp)
                            .testTag("model-add-provider"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(24.dp)
                                .clip(CircleShape)
                                .background(colors.accent.copy(alpha = 0.14f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Default.Add,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                        Text(
                            text = text("Add provider", "添加服务商"),
                            style = MaterialTheme.typography.bodyLarge,
                            fontWeight = FontWeight.Medium,
                            color = colors.accent,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ModelSearchBottomSheet(
    models: List<InferenceModelOption>,
    selectedModelId: String,
    recommendedModelId: String?,
    text: (String, String) -> String,
    onSelect: (InferenceModelOption) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    var query by remember { mutableStateOf("") }
    val filtered = remember(models, query) {
        val words = query.trim().lowercase(Locale.ROOT).split(" ").filter(String::isNotBlank)
        if (words.isEmpty()) models
        else models.filter { model ->
            val haystack = "${model.name} ${model.modelId}".lowercase(Locale.ROOT)
            words.all { haystack.contains(it) }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = text("Choose a model", "选择模型"),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
            )
            if (models.size > 6) {
                SpatialGlassTextField(
                    value = query,
                    onValueChange = { query = it },
                    label = text("Search ${models.size} models", "搜索 ${models.size} 个模型"),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (filtered.isEmpty()) {
                Text(
                    text = text("No matching models.", "没有找到匹配的模型。"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.textSecondary,
                    modifier = Modifier.padding(vertical = 20.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 460.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    items(filtered, key = { it.modelId }) { model ->
                        val selected = model.modelId == selectedModelId
                        val isRecommended = model.modelId == recommendedModelId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(if (selected) colors.accent.copy(alpha = 0.10f) else Color.Transparent)
                                .clickable { onSelect(model) }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = model.name,
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        color = colors.textPrimary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (isRecommended) {
                                        Text(
                                            text = text("Recommended", "推荐"),
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = Color(0xFF7C4DFF),
                                            modifier = Modifier
                                                .clip(CircleShape)
                                                .background(Color(0xFF7C4DFF).copy(alpha = 0.14f))
                                                .padding(horizontal = 7.dp, vertical = 2.dp),
                                        )
                                    }
                                }
                                Text(
                                    text = model.modelId,
                                    fontFamily = FontFamily.Monospace,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (selected) {
                                Icon(
                                    imageVector = Icons.Default.Check,
                                    contentDescription = null,
                                    tint = colors.accent,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
