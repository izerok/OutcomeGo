import SwiftUI

private var isChineseUI: Bool {
  AppLanguage.current.locale.identifier.lowercased().hasPrefix("zh")
}

private enum PersonalUsageBreakdownTab: String, CaseIterable, Identifiable {
  case period
  case model
  case bot
  case taskType

  var id: String { rawValue }

  var title: String {
    switch self {
    case .period: return isChineseUI ? "按周期" : "Period"
    case .model: return isChineseUI ? "按模型" : "Model"
    case .bot: return isChineseUI ? "按 Bot" : "Bot"
    case .taskType: return isChineseUI ? "任务类型" : "Tasks"
    }
  }
}

private func periodTitle(_ period: PersonalUsagePeriod) -> String {
  switch period {
  case .today: return isChineseUI ? "今日" : "Today"
  case .last7Days: return isChineseUI ? "近 7 天" : "Last 7 days"
  case .last30Days: return isChineseUI ? "近 30 天" : "Last 30 days"
  case .currentMonth: return isChineseUI ? "本月" : "This month"
  case .all: return isChineseUI ? "全部" : "All time"
  }
}

private func taskTypeTitle(_ type: UsageTaskType) -> String {
  switch type {
  case .chat: return isChineseUI ? "对话" : "Chat"
  case .routine: return isChineseUI ? "定时任务" : "Routine"
  case .cloudComputer: return isChineseUI ? "云电脑" : "Cloud computer"
  case .other: return isChineseUI ? "其他 / 后台" : "Other / Background"
  }
}

private func taskTypeIcon(_ type: UsageTaskType) -> String {
  switch type {
  case .chat: return "message"
  case .routine: return "clock"
  case .cloudComputer: return "desktopcomputer"
  case .other: return "sparkles"
  }
}

private func trimTrailingZeros(_ raw: String) -> String {
  var result = raw
  if result.contains(".") {
    while result.last == "0" { result.removeLast() }
    if result.last == "." { result.removeLast() }
  }
  return result
}

private func formattedTokenCount(_ value: Int64?, status: PersonalUsageSummaryStatus? = nil) -> String {
  if status == .empty { return "0" }
  guard let value else { return isChineseUI ? "未知" : "Unknown" }
  let absVal = value < 0 ? -Double(value) : Double(value)
  if absVal >= 1_000_000_000 {
    return "\(trimTrailingZeros(String(format: "%.2f", Double(value) / 1_000_000_000)))B"
  }
  if absVal >= 1_000_000 {
    return "\(trimTrailingZeros(String(format: "%.2f", Double(value) / 1_000_000)))M"
  }
  if absVal >= 10_000 {
    return "\(trimTrailingZeros(String(format: "%.1f", Double(value) / 1_000)))K"
  }
  return NumberFormatter.localizedString(from: NSNumber(value: value), number: .decimal)
}

private func formattedRatioPercent(_ part: Int64?, of whole: Int64?) -> String? {
  guard let part, let whole, whole > 0, part >= 0 else { return nil }
  let pct = min(100, max(0, ((Double(part) / Double(whole)) * 1000).rounded() / 10))
  return trimTrailingZeros(String(format: "%.1f", pct))
}

private func formattedCacheCountSubtitle(_ metrics: TokenUsageMetrics) -> String? {
  guard let cached = metrics.cachedInputTokens, cached > 0 else { return nil }
  let count = formattedTokenCount(cached)
  return isChineseUI ? "缓存 \(count)" : "Cached \(count)"
}

private func formattedCacheBadge(_ metrics: TokenUsageMetrics) -> String? {
  guard let rate = formattedRatioPercent(metrics.cachedInputTokens, of: metrics.inputTokens) else {
    return nil
  }
  return "\(rate)%"
}

private func formattedReasoningCountSubtitle(_ metrics: TokenUsageMetrics) -> String? {
  guard let reasoning = metrics.reasoningTokens, reasoning > 0 else { return nil }
  let count = formattedTokenCount(reasoning)
  return isChineseUI ? "推理 \(count)" : "Reasoning \(count)"
}

private func formattedReasoningBadge(_ metrics: TokenUsageMetrics) -> String? {
  guard let reasoning = metrics.reasoningTokens, reasoning > 0,
    let rate = formattedRatioPercent(reasoning, of: metrics.outputTokens)
  else { return nil }
  return "\(rate)%"
}

private func formattedInt(_ value: Int) -> String {
  formattedTokenCount(Int64(value))
}

private func statusNote(for view: PersonalTokenUsageDetailsView) -> String? {
  switch view.status {
  case .empty:
    return isChineseUI ? "该周期内暂无模型调用记录。" : "No model calls recorded in this period."
  case .partial:
    let count = view.summary.unknownInvocationCount
    return isChineseUI
      ? "另有 \(count) 次调用上游未返回 Token 数据，未计入合计。"
      : "Some calls (\(count)) did not report token counts and are excluded from totals."
  case .unknown:
    return isChineseUI
      ? "该周期内的调用均未收到上游返回的 Token 数据。"
      : "Upstream providers did not return token counts for calls in this period."
  case .ready:
    return nil
  }
}

/// Summary card shown at the top of Settings → Model in personal spaces.
struct PersonalTokenUsageCardSection: View {
  @Environment(AppStore.self) private var store
  let providers: [InferenceProvider]
  let models: [InferenceModel]

  @State private var period: PersonalUsagePeriod = .last30Days
  @State private var details: PersonalTokenUsageDetailsView?
  @State private var loading = true
  @State private var unsupported = false
  @State private var errorMessage: String?

  var body: some View {
    Section {
      HStack {
        Text(isChineseUI ? "统计周期" : "Period")
          .foregroundStyle(NativePalette.text)
        Spacer()
        Menu {
          ForEach(PersonalUsagePeriod.allCases, id: \.self) { candidate in
            Button {
              period = candidate
            } label: {
              HStack {
                Text(periodTitle(candidate))
                if candidate == period { Image(systemName: "checkmark") }
              }
            }
          }
        } label: {
          HStack(spacing: 4) {
            Text(periodTitle(period))
            Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
          }
          .foregroundStyle(NativePalette.muted)
        }
        .accessibilityIdentifier("personal-usage-period-picker")
      }

      if unsupported {
        Text(
          isChineseUI
            ? "当前服务端版本暂不支持详细用量统计，升级服务端后即可查看。"
            : "This server version does not support detailed token usage statistics yet."
        )
        .font(.footnote)
        .foregroundStyle(NativePalette.muted)
      } else if loading && details == nil {
        LoadingOrbLabel(title: isChineseUI ? "正在加载用量…" : "Loading token usage…")
      } else if let errorMessage, details == nil {
        VStack(alignment: .leading, spacing: 8) {
          Text(errorMessage).font(.footnote).foregroundStyle(.red)
          Button(isChineseUI ? "重试" : "Try again") {
            Task { await load() }
          }
          .font(.footnote.weight(.medium))
        }
      } else if let details {
        let totalText = formattedTokenCount(details.summary.totalTokens, status: details.status)
        let inputText = formattedTokenCount(details.summary.inputTokens, status: details.status)
        let outputText = formattedTokenCount(details.summary.outputTokens, status: details.status)

        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
          UsageMetricTile(
            title: isChineseUI ? "总 Token 数" : "Total tokens",
            value: totalText,
            subtitle: nil
          )
          UsageMetricTile(
            title: isChineseUI ? "调用次数" : "Invocations",
            value: formattedInt(details.summary.invocationCount),
            subtitle: nil
          )
          UsageMetricTile(
            title: isChineseUI ? "输入 Token" : "Input tokens",
            value: inputText,
            badge: formattedCacheBadge(details.summary),
            subtitle: formattedCacheCountSubtitle(details.summary)
          )
          UsageMetricTile(
            title: isChineseUI ? "输出 Token" : "Output tokens",
            value: outputText,
            badge: formattedReasoningBadge(details.summary),
            subtitle: formattedReasoningCountSubtitle(details.summary)
          )
        }
        .padding(.vertical, 4)

        if let note = statusNote(for: details) {
          Text(note)
            .font(.footnote)
            .foregroundStyle(details.status == .empty ? NativePalette.muted : .orange)
        }

        NavigationLink {
          PersonalTokenUsageDetailView(
            initialPeriod: period,
            initialDetails: details,
            providers: providers,
            models: models
          )
        } label: {
          HStack {
            Text(isChineseUI ? "查看详细统计" : "View details")
              .foregroundStyle(NativePalette.text)
            Spacer()
            Text(isChineseUI ? "周期 / 模型 / Bot / 任务" : "Period, Model, Bot, Task")
              .font(.footnote)
              .foregroundStyle(NativePalette.muted)
          }
        }
        .accessibilityIdentifier("personal-usage-view-details")
      }
    } header: {
      HStack {
        Text(isChineseUI ? "Token 用量" : "Token usage")
        Spacer()
        if loading && details != nil {
          ProgressView().controlSize(.mini)
        } else if !unsupported {
          Button {
            Task { await load() }
          } label: {
            Image(systemName: "arrow.clockwise").font(.caption)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(isChineseUI ? "刷新" : "Refresh")
        }
      }
    }
    .task(id: period) {
      await load()
    }
  }

  private func load() async {
    loading = true
    errorMessage = nil
    unsupported = false
    defer { loading = false }
    do {
      details = try await store.fetchPersonalTokenUsageDetails(period: period)
    } catch {
      if UserFacingError.isCancelled(error) { return }
      if (error as? APIError)?.status == 404 {
        unsupported = true
        details = nil
      } else {
        errorMessage = UserFacingError.message(error)
      }
    }
  }
}

private struct UsageMetricTile: View {
  let title: String
  let value: String
  var badge: String? = nil
  let subtitle: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 4) {
        Text(title)
          .font(.caption)
          .foregroundStyle(NativePalette.muted)
          .lineLimit(1)
        Spacer(minLength: 4)
        if let badge {
          Text(badge)
            .font(.caption2.weight(.medium))
            .monospacedDigit()
            .foregroundStyle(NativePalette.muted)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
        }
      }
      Text(value)
        .font(.subheadline.weight(.semibold))
        .monospacedDigit()
        .foregroundStyle(NativePalette.text)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
      if let subtitle {
        Text(subtitle)
          .font(.caption2)
          .foregroundStyle(NativePalette.muted)
          .lineLimit(1)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(10)
    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
  }
}

struct PersonalTokenUsageDetailView: View {
  @Environment(AppStore.self) private var store
  let providers: [InferenceProvider]
  let models: [InferenceModel]

  @State private var period: PersonalUsagePeriod
  @State private var activeTab: PersonalUsageBreakdownTab = .period
  @State private var details: PersonalTokenUsageDetailsView?
  @State private var loading = false
  @State private var errorMessage: String?

  init(
    initialPeriod: PersonalUsagePeriod,
    initialDetails: PersonalTokenUsageDetailsView?,
    providers: [InferenceProvider],
    models: [InferenceModel]
  ) {
    _period = State(initialValue: initialPeriod)
    _details = State(initialValue: initialDetails)
    self.providers = providers
    self.models = models
  }

  var body: some View {
    NativeForm {
      Section {
        Picker(isChineseUI ? "统计周期" : "Period", selection: $period) {
          ForEach(PersonalUsagePeriod.allCases, id: \.self) { candidate in
            Text(periodTitle(candidate)).tag(candidate)
          }
        }
        Picker(isChineseUI ? "拆分维度" : "Dimension", selection: $activeTab) {
          ForEach(PersonalUsageBreakdownTab.allCases) { tab in
            Text(tab.title).tag(tab)
          }
        }
        .pickerStyle(.segmented)
      }

      if let details {
        Section {
          LabeledContent(
            isChineseUI ? "总 Token 数" : "Total tokens",
            value: formattedTokenCount(details.summary.totalTokens, status: details.status)
          )
          .monospacedDigit()
          LabeledContent(
            isChineseUI ? "输入 Token" : "Input tokens",
            value: formattedTokenCount(details.summary.inputTokens, status: details.status)
          )
          .monospacedDigit()
          if let cacheBadge = formattedCacheBadge(details.summary) {
            LabeledContent(
              isChineseUI ? "缓存命中率" : "Cache hit rate",
              value: formattedCacheCountSubtitle(details.summary).map { "\($0) (\(cacheBadge))" } ?? cacheBadge
            )
            .monospacedDigit()
          }
          LabeledContent(
            isChineseUI ? "输出 Token" : "Output tokens",
            value: formattedTokenCount(details.summary.outputTokens, status: details.status)
          )
          .monospacedDigit()
          if let reasoningBadge = formattedReasoningBadge(details.summary) {
            LabeledContent(
              isChineseUI ? "推理占比" : "Reasoning share",
              value: formattedReasoningCountSubtitle(details.summary).map { "\($0) (\(reasoningBadge))" } ?? reasoningBadge
            )
            .monospacedDigit()
          }
          LabeledContent(
            isChineseUI ? "调用次数" : "Invocations",
            value: formattedInt(details.summary.invocationCount)
          )
          .monospacedDigit()
          if let note = statusNote(for: details) {
            Text(note)
              .font(.footnote)
              .foregroundStyle(details.status == .empty ? NativePalette.muted : .orange)
          }
        } header: {
          Text(isChineseUI ? "汇总" : "Summary")
        }

        Section {
          if details.status == .empty {
            Text(isChineseUI ? "该周期内暂无模型调用记录。" : "No model calls recorded in this period.")
              .font(.footnote)
              .foregroundStyle(NativePalette.muted)
          } else {
            switch activeTab {
            case .period:
              periodSection(details.byPeriod)
            case .model:
              ForEach(details.byModel) { item in
                let display = resolvedModelDisplay(item)
                BreakdownItemRow(
                  icon: "cpu",
                  primary: display.primary,
                  secondary: display.secondary,
                  metrics: item.metrics,
                  sharePercent: item.sharePercent
                )
              }
            case .bot:
              ForEach(details.byBot) { item in
                BreakdownItemRow(
                  leading: {
                    PersonalUsageBotAvatarView(item: item)
                  },
                  primary: resolvedBotDisplay(item),
                  secondary: nil,
                  metrics: item.metrics,
                  sharePercent: item.sharePercent
                )
              }
            case .taskType:
              ForEach(details.byTaskType) { item in
                BreakdownItemRow(
                  icon: taskTypeIcon(item.taskType),
                  primary: taskTypeTitle(item.taskType),
                  secondary: nil,
                  metrics: item.metrics,
                  sharePercent: item.sharePercent
                )
              }
            }
          }
        } header: {
          Text(activeTab.title)
        }
      } else if loading {
        Section {
          LoadingOrbLabel(title: isChineseUI ? "正在加载用量…" : "Loading token usage…")
        }
      } else if let errorMessage {
        Section {
          Text(errorMessage).font(.footnote).foregroundStyle(.red)
          Button(isChineseUI ? "重试" : "Try again") {
            Task { await reload() }
          }
        }
      }
    }
    .navigationTitle(isChineseUI ? "Token 用量详情" : "Token usage details")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          Task { await reload() }
        } label: {
          Image(systemName: "arrow.clockwise")
        }
        .disabled(loading)
      }
    }
    .task(id: period) {
      await reload()
    }
    .refreshable {
      await reload()
    }
  }

  @ViewBuilder
  private func periodSection(_ buckets: [PersonalUsagePeriodBucket]) -> some View {
    let maxTokens = max(1, buckets.compactMap { $0.metrics.totalTokens }.max() ?? 1)
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .bottom, spacing: 3) {
        ForEach(buckets) { bucket in
          let tokens = bucket.metrics.totalTokens ?? 0
          let ratio = tokens > 0 ? max(0.06, Double(tokens) / Double(maxTokens)) : 0.02
          RoundedRectangle(cornerRadius: 2)
            .fill(tokens > 0 ? Color.primary.opacity(0.75) : Color.primary.opacity(0.1))
            .frame(maxWidth: .infinity)
            .frame(height: CGFloat(ratio * 84))
        }
      }
      .frame(height: 88, alignment: .bottom)
      if let first = buckets.first, let last = buckets.last {
        HStack {
          Text(first.label)
          Spacer()
          Text(last.label)
        }
        .font(.caption2.monospaced())
        .foregroundStyle(NativePalette.muted)
      }
    }
    .padding(.vertical, 4)

    ForEach(buckets.filter { $0.metrics.invocationCount > 0 }.reversed()) { bucket in
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text(bucket.bucketKey).font(.subheadline.monospaced())
          Text(
            isChineseUI
              ? "输入 \(formattedTokenCount(bucket.metrics.inputTokens)) · 输出 \(formattedTokenCount(bucket.metrics.outputTokens)) · \(bucket.metrics.invocationCount) 次"
              : "In \(formattedTokenCount(bucket.metrics.inputTokens)) · Out \(formattedTokenCount(bucket.metrics.outputTokens)) · \(bucket.metrics.invocationCount) calls"
          )
          .font(.caption)
          .foregroundStyle(NativePalette.muted)
        }
        Spacer()
        Text(formattedTokenCount(bucket.metrics.totalTokens))
          .font(.subheadline.weight(.medium))
          .monospacedDigit()
      }
    }
  }

  private func resolvedModelDisplay(_ item: PersonalUsageModelItem) -> (primary: String, secondary: String?) {
    let matchedProvider = item.providerId.flatMap { id in providers.first(where: { $0.id == id }) }
    let matchedModel = item.modelId.flatMap { id in models.first(where: { $0.modelId == id }) }
    let modelLabel = matchedModel?.name ?? item.modelName ?? item.modelId
    let providerLabel = matchedProvider?.displayName ?? item.providerName ?? item.providerId
    if let modelLabel {
      return (modelLabel, providerLabel)
    }
    return (isChineseUI ? "未知模型" : "Unknown model", providerLabel)
  }

  private func resolvedBotDisplay(_ item: PersonalUsageBotItem) -> String {
    if item.system { return isChineseUI ? "系统 / 后台任务" : "System / Background" }
    if item.deleted || item.botName == nil {
      return isChineseUI ? "已删除的机器人" : "Deleted bot"
    }
    return item.botName!
  }

  private func reload() async {
    loading = true
    errorMessage = nil
    defer { loading = false }
    do {
      details = try await store.fetchPersonalTokenUsageDetails(period: period)
    } catch {
      if !UserFacingError.isCancelled(error) {
        errorMessage = UserFacingError.message(error)
      }
    }
  }
}

private struct PersonalUsageBotAvatarView: View {
  @Environment(AppStore.self) private var store
  let item: PersonalUsageBotItem
  @State private var photo: UIImage?

  private var liveBot: Bot? {
    guard let botId = item.botId else { return nil }
    return store.state.bootstrap?.bots.first(where: { $0.id == botId })
  }

  private var hasCustomAvatar: Bool {
    liveBot?.hasAvatar ?? item.hasAvatar
  }

  private var resolvedIcon: String {
    liveBot?.icon ?? item.botIcon ?? "chip"
  }

  private var resolvedColor: String {
    liveBot?.color ?? item.botColor ?? "4F7CFF"
  }

  private var avatarCacheKey: String {
    "\(item.botId ?? "")-\(hasCustomAvatar)-\(liveBot?.updatedAt ?? item.botUpdatedAt ?? "")-\(resolvedIcon)-\(resolvedColor)"
  }

  var body: some View {
    Group {
      if item.system {
        Image(systemName: "sparkles")
          .font(.footnote)
          .foregroundStyle(NativePalette.muted)
          .frame(width: 24, height: 24)
      } else if item.deleted || item.botId == nil {
        Image(systemName: "person.crop.circle")
          .font(.subheadline)
          .foregroundStyle(NativePalette.muted)
          .frame(width: 24, height: 24)
      } else if let photo {
        Image(uiImage: photo)
          .resizable()
          .scaledToFill()
          .frame(width: 24, height: 24, alignment: .top)
          .clipShape(Circle())
      } else {
        BotGlyph(
          color: Color(hex: resolvedColor),
          kind: resolvedIcon,
          size: 24,
          mode: .still
        )
      }
    }
    .task(id: avatarCacheKey) {
      photo = nil
      guard !item.system, !item.deleted, let botId = item.botId, hasCustomAvatar,
        let api = store.api
      else { return }
      let path = "/api/v0/bots/\(API.segment(botId))/avatar"
      if let (data, _) = try? await api.raw(path), !Task.isCancelled {
        photo = UIImage(data: data)
      }
    }
  }
}

private struct BreakdownItemRow<Leading: View>: View {
  let leading: Leading
  let primary: String
  let secondary: String?
  let metrics: TokenUsageMetrics
  let sharePercent: Double

  init(
    @ViewBuilder leading: () -> Leading,
    primary: String,
    secondary: String?,
    metrics: TokenUsageMetrics,
    sharePercent: Double
  ) {
    self.leading = leading()
    self.primary = primary
    self.secondary = secondary
    self.metrics = metrics
    self.sharePercent = sharePercent
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center) {
        leading
        VStack(alignment: .leading, spacing: 2) {
          Text(primary).font(.subheadline.weight(.medium))
          if let secondary {
            Text(secondary).font(.caption).foregroundStyle(NativePalette.muted)
          }
        }
        Spacer()
        VStack(alignment: .trailing, spacing: 2) {
          Text(formattedTokenCount(metrics.totalTokens))
            .font(.subheadline.weight(.semibold))
            .monospacedDigit()
          Text(String(format: "%.1f%%", sharePercent))
            .font(.caption2)
            .foregroundStyle(NativePalette.muted)
        }
      }
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(Color.primary.opacity(0.08))
          Capsule()
            .fill(Color.primary.opacity(0.75))
            .frame(width: max(sharePercent > 0 ? 4 : 0, geo.size.width * min(1, sharePercent / 100)))
        }
      }
      .frame(height: 5)
      let cachePart: String = {
        guard let cached = metrics.cachedInputTokens, cached > 0,
          let rate = formattedRatioPercent(cached, of: metrics.inputTokens)
        else { return "" }
        return isChineseUI ? " · 缓存命中 \(rate)%" : " · \(rate)% cached"
      }()
      Text(
        isChineseUI
          ? "输入 \(formattedTokenCount(metrics.inputTokens))\(cachePart) · 输出 \(formattedTokenCount(metrics.outputTokens)) · \(metrics.invocationCount) 次调用"
          : "In \(formattedTokenCount(metrics.inputTokens))\(cachePart) · Out \(formattedTokenCount(metrics.outputTokens)) · \(metrics.invocationCount) calls"
      )
      .font(.caption)
      .foregroundStyle(NativePalette.muted)
    }
    .padding(.vertical, 3)
  }
}

private extension BreakdownItemRow where Leading == AnyView {
  init(
    icon: String,
    primary: String,
    secondary: String?,
    metrics: TokenUsageMetrics,
    sharePercent: Double
  ) {
    self.init(
      leading: {
        AnyView(
          Image(systemName: icon)
            .font(.footnote)
            .foregroundStyle(NativePalette.muted)
            .frame(width: 24, height: 24)
        )
      },
      primary: primary,
      secondary: secondary,
      metrics: metrics,
      sharePercent: sharePercent
    )
  }
}
