import SwiftUI

struct ImageGenerationSettingsView: View {
  @Environment(AppStore.self) private var store
  @State private var saved: ImageGenerationSettings?
  @State private var unsupported = false
  @State private var loadError: String?
  @State private var model: ImageModelRef?
  @State private var editModel: ImageModelRef?
  @State private var limit = ""
  @State private var busy = false
  @State private var feedback: ImageGenerationFeedback?

  var body: some View {
    if store.hidesModelSettings {
      EnterpriseManagedNoticeView(
        title: "生图能力",
        detail: "企业空间的图像生成模型由企业 Hub 统一配置与调度，员工端不提供模型修改或测试入口。")
    } else {
      imageGenerationForm
    }
  }

  private var imageGenerationForm: some View {
    NativeForm {
      if let saved {
        Section {
          ImageModelPicker(
            selection: Binding(
              get: { model },
              set: { selected in
                if selected == nil { clearModel() } else { model = selected }
              }),
            providers: saved.providers)
        } header: {
          Text("Generation model")
        }
        .disabled(busy)
        Section {
          Toggle("Use a separate edit model", isOn: Binding(
            get: { editModel != nil },
            set: { editModel = $0 ? model : nil }))
            .tint(NativePalette.toggle)
          if editModel != nil {
            ImageModelPicker(selection: $editModel, providers: saved.providers)
          } else {
            Text("Follow generation model").font(.footnote).foregroundStyle(NativePalette.muted)
          }
        } header: {
          Text("Edit model")
        }
        .disabled(readyModel == nil || busy)
        Section {
          TextField("Image calls per turn", text: $limit)
            .keyboardType(.numberPad)
            .disabled(busy)
          Button("Save") { Task { await save() } }.disabled(!canSave || busy)
          Button("Clear generation model", role: .destructive, action: clearModel)
            .disabled(model == nil || busy)
        } footer: {
          Text("Leave blank for unlimited calls. Enter a whole number from 1 to 100.")
            .foregroundStyle(validLimit ? NativePalette.muted : NativePalette.destructive)
        }
        Section {
          Text("Tests make a real request and may incur a charge.")
            .font(.footnote).foregroundStyle(NativePalette.muted)
          Button("Test generation") {
            if let readyModel { Task { await test(readyModel, mode: .generate) } }
          }.disabled(readyModel == nil || busy)
          Button("Test editing") {
            if let effectiveEdit { Task { await test(effectiveEdit, mode: .edit) } }
          }.disabled(readyModel == nil || effectiveEdit == nil || busy)
          if busy { ProgressView("Working…") }
          if let feedback {
            Text(feedback.message)
              .foregroundStyle(feedback.ok ? NativePalette.muted : NativePalette.destructive)
          }
        } footer: {
          Text("Images selected for editing are uploaded to the chosen provider.")
        }
        if let reason = saved.catalogError {
          Section { Text(localizedImageMessage(reason)).foregroundStyle(NativePalette.warning) }
        }
        if !supportedBots.isEmpty {
          Section {
            ForEach(supportedBots) { bot in
              botToggle(bot)
            }
          } header: {
            Text("Bot image generation")
          } footer: {
            if saved.model == nil && supportedBots.contains(where: { $0.imageGenerationEnabled == true }) {
              Text("Configure a generation model before using this feature.")
            }
          }
        }
      } else if unsupported {
        Section { Text("Update the server to use image generation.") }
      } else if let loadError {
        Section {
          Text(loadError).foregroundStyle(NativePalette.destructive)
          Button("Try again") { Task { await load() } }
        }
      } else {
        Section { ProgressView("Loading…") }
      }
    }
    .navigationTitle("Image generation")
    .navigationBarTitleDisplayMode(.inline)
    .task { await load() }
  }

  private var supportedBots: [Bot] { store.bots.filter { $0.imageGenerationEnabled != nil } }
  private var readyModel: ImageModelRef? { complete(model) }
  private var effectiveEdit: ImageModelRef? { complete(editModel ?? model) }
  private var trimmedLimit: String { limit.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var maximum: Int? { Int(trimmedLimit) }
  private var validLimit: Bool {
    trimmedLimit.isEmpty || (trimmedLimit.allSatisfy(\.isNumber) && maximum.map { (1...100).contains($0) } == true)
  }
  private var canSave: Bool {
    validLimit && (model == nil || readyModel != nil) && (editModel == nil || effectiveEdit != nil)
  }

  private func complete(_ model: ImageModelRef?) -> ImageModelRef? {
    guard var model, !model.providerId.isEmpty else { return nil }
    model.modelId = model.modelId.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.modelId.isEmpty ? nil : model
  }

  private func clearModel() {
    model = nil
    editModel = nil
  }

  private func apply(_ settings: ImageGenerationSettings) {
    saved = settings
    model = settings.model
    editModel = settings.editModel
    limit = settings.maxCallsPerTurn.map(String.init) ?? ""
  }

  private func load() async {
    loadError = nil
    do {
      let view = try await store.request(ImageGenerationSettings.path).decode(ImageGenerationSettings.self)
      apply(view)
    } catch let error as APIError where error.status == 404 {
      unsupported = true
    } catch {
      if !Task.isCancelled { loadError = localizedImageMessage(error.localizedDescription) }
    }
  }

  private func save() async {
    guard let saved, canSave, !busy else { return }
    busy = true
    feedback = nil
    defer { busy = false }
    do {
      let input = ImageGenerationSettingsUpdate(model: readyModel, editModel: complete(editModel), maxCallsPerTurn: maximum)
      var view = try await store.request(ImageGenerationSettings.path, method: "PUT", body: .encode(input))
        .decode(ImageGenerationSettings.self)
      view.providers = saved.providers
      view.catalogError = saved.catalogError
      apply(view)
      feedback = ImageGenerationFeedback(ok: true, message: L10n.text("Image generation settings saved."))
    } catch {
      if !Task.isCancelled { feedback = ImageGenerationFeedback(ok: false, message: localizedImageMessage(error.localizedDescription)) }
    }
  }

  private func test(_ model: ImageModelRef, mode: ImageGenerationTestInput.Mode) async {
    guard !busy else { return }
    busy = true
    feedback = nil
    defer { busy = false }
    do {
      let input = ImageGenerationTestInput(model: model, mode: mode)
      let result = try await store.request(
        ImageGenerationTestInput.path, method: "POST", body: .encode(input),
        timeout: ImageGenerationTestInput.testTimeout
      ).decode(ImageGenerationTestResult.self)
      feedback = ImageGenerationFeedback(ok: result.ok, message: localizedImageMessage(result.message))
    } catch {
      if !Task.isCancelled { feedback = ImageGenerationFeedback(ok: false, message: localizedImageMessage(error.localizedDescription)) }
    }
  }

  private func botToggle(_ bot: Bot) -> some View {
    let path = "/api/v0/bots/\(API.segment(bot.id))"
    return Toggle(bot.name, isOn: Binding(
      get: { store.bots.first { $0.id == bot.id }?.imageGenerationEnabled ?? false },
      set: { enabled in
        Task {
          await store.mutate(path, method: "PATCH", body: .object(["imageGenerationEnabled": .bool(enabled)]))
        }
      }))
      .tint(NativePalette.toggle)
      .disabled(store.busy.contains(path))
  }
}

private struct ImageGenerationFeedback {
  let ok: Bool
  let message: String
}

private struct ImageModelPicker: View {
  @Binding var selection: ImageModelRef?
  let providers: [ImageGenerationProvider]

  private var provider: ImageGenerationProvider? {
    providers.first { $0.providerId == selection?.providerId }
  }

  var body: some View {
    let candidate = provider?.models.first { $0.modelId == selection?.modelId.trimmingCharacters(in: .whitespacesAndNewlines) }
    Picker("Provider", selection: Binding(
      get: { selection?.providerId ?? "" },
      set: { id in
        if id != selection?.providerId { selection = id.isEmpty ? nil : ImageModelRef(providerId: id, modelId: "") }
      })) {
        Text("Choose a provider").tag("")
        if let id = selection?.providerId, provider == nil { Text(id).tag(id) }
        ForEach(providers) { provider in Text(provider.name).tag(provider.providerId) }
      }
    if let models = provider?.models, !models.isEmpty {
      Picker("Model", selection: Binding(
        get: { candidate?.modelId ?? "" },
        set: { selection?.modelId = $0 })) {
          Text("Enter a model ID").tag("")
          ForEach(models) { model in
            Text(verbatim: "\(model.name) · \(capability(model))").tag(model.modelId)
          }
        }
    }
    TextField("Model ID", text: Binding(
      get: { selection?.modelId ?? "" },
      set: { selection?.modelId = $0 }))
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .disabled(selection == nil)
    if let id = selection?.modelId, !id.isEmpty {
      Text(capability(candidate)).font(.footnote).foregroundStyle(NativePalette.muted)
    }
    if let message = provider?.message {
      Text(localizedImageMessage(message)).font(.footnote).foregroundStyle(NativePalette.muted)
    }
  }

  private func capability(_ model: ImageGenerationModel?) -> String {
    switch model?.editing {
    case true?: model?.textToImage == false ? L10n.text("Editing only") : L10n.text("Supports image editing")
    case false?: L10n.text("Image editing unavailable")
    case nil: L10n.text("Image editing capability unknown")
    }
  }
}

private func localizedImageMessage(_ message: String) -> String {
  switch message {
  case "Could not reach the computer for image generation.":
    L10n.text("Could not reach the computer for image generation.")
  case "This computer version does not support image generation.":
    L10n.text("This computer version does not support image generation.")
  case "No image models were listed. Enter a model ID manually.":
    L10n.text("No image models were listed. Enter a model ID manually.")
  case "The provider returned a valid image.":
    L10n.text("The provider returned a valid image.")
  default: message
  }
}
