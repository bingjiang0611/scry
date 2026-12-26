import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import RemoteTransport
#if canImport(UIKit)
import UIKit
#endif

struct MessageComposer: View {
  @Binding var draft: AppModel.ComposerDraft
  var attachments: [DraftAttachment] {
    get { draft.attachments }
    nonmutating set { draft.attachments = newValue }
  }
  let placeholder: String
  var disabled = false
  var sendDisabled = false
  // Why the arrow cannot send right now. Shown next to the composer so a blocked
  // send never looks like a dead button; nil when sending is possible or the
  // only missing piece is draft text.
  var sendBlockReason: String?
  var onRestoreContext: (() -> Void)?
  var projectLabel: String?
  var onProject: (() -> Void)?
  var providerId: String?
  var submissionError: String?
  var hostLabel: String?
  var contextLabel: String?
  var onContext: (() -> Void)?
  var selectionTransition: Namespace.ID?
  var contextLocked = false
  var modelOptions: [G0Transport.RunModelOption] = []
  var selectedModelId: String?
  var modelSelectionIssue: String?
  var onModel: ((String?) -> Void)?
  var effortOptions: [G0Transport.RunControlOption] = []
  var selectedEffort: String?
  var onEffort: ((String?) -> Void)?
  var permissionOptions: [G0Transport.RunControlOption] = []
  var selectedPermission = "default"
  var permissionIssue: String?
  var onPermission: ((String) -> Void)?
  var slashCommands: [G0Transport.RunCommandRef] = []
  var slashCommandsLoading = false
  var slashCommandsReason: String?
  var onRefreshSlashCommands: (() -> Void)?
  // Non-nil asks for the keyboard. The new-session page passes a ticket, so a
  // repeat "new session" request focuses again instead of being a silent no-op.
  var focusTicket: Int?
  var transitionSource = false
  let onSend: () -> Void

  @State private var showModelEffort = false
  @State private var showPhotos = false
  @State private var showFiles = false
  @State private var photoItems: [PhotosPickerItem] = []
  @State var attachmentError: String?
  @State var previewing: AttachmentPreviewItem?
  @Namespace var imageTransition
  @AccessibilityFocusState var previewSource: UUID?
  @FocusState private var inputFocused: Bool
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  let maxCount = DraftAttachment.maxCount
  let maxEachBytes = DraftAttachment.maxEachBytes

  private var slashToken: String? {
    guard draft.text.hasPrefix("/") else { return nil }
    let value = String(draft.text.dropFirst())
    guard !value.contains(where: { $0.isWhitespace }) else { return nil }
    return value.lowercased()
  }

  private var slashMatches: [G0Transport.RunCommandRef] {
    guard let token = slashToken else { return [] }
    let matches = slashCommands.filter {
      token.isEmpty || $0.name.lowercased().hasPrefix(token) || $0.description.localizedCaseInsensitiveContains(token)
    }
    return Array(matches.prefix(8))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if projectLabel != nil || contextLabel != nil {
        HStack(spacing: 6) {
          if let projectLabel {
            Button { onProject?() } label: {
              controlCapsule(projectLabel, symbol: Symbol.folder).zoomSource("project", in: selectionTransition)
            }
              .buttonStyle(.plain).disabled(disabled)
              .accessibilityIdentifier("project-control")
          }
          if let contextLabel { contextControl(contextLabel) }
          Spacer(minLength: 0)
          if let hostLabel { Text(hostLabel).font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(1) }
        }
        .padding(.horizontal, 10)
        Rectangle().fill(Palette.border3).frame(height: 0.5)
      }
      VStack(alignment: .leading, spacing: 0) {
        if let submissionError {
          Text(submissionError).font(Typography.meta).foregroundStyle(Palette.warnText).padding(.top, 8)
        }
        if slashToken != nil && !disabled && onRestoreContext == nil { slashMenu.padding(.bottom, 8) }
        if !attachments.isEmpty {
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) { ForEach(attachments) { attachmentChip($0) } }
          }.padding(.top, 8)
        }
        TextField(placeholder, text: $draft.text, axis: .vertical)
          .font(Typography.reply).lineLimit(1...6).disabled(disabled)
          .focused($inputFocused)
          .accessibilityIdentifier("message-input")
          .conversationElement(transitionSource ? .submittedText : nil, captures: !draft.text.isEmpty)
          .padding(.horizontal, 4).padding(.top, 12).padding(.bottom, 6)
        if dynamicTypeSize.isAccessibilitySize {
          HStack(spacing: 2) {
            attachmentPermissionMenu
            sessionControl
            Spacer(minLength: 0)
            keyboardControl
          }
          HStack(spacing: 2) {
            if hasModelControl { modelEffortControl }
            Spacer(minLength: 0)
            sendControl
          }
        } else {
          HStack(spacing: 2) {
            attachmentPermissionMenu
            sessionControl
            Spacer(minLength: 0)
            if hasModelControl { modelEffortControl }
            keyboardControl
            sendControl
          }
        }
        if let sendBlockReason {
          HStack(alignment: .center, spacing: 8) {
            Text(ConnectionCopy.sendBlocked(sendBlockReason)).font(Typography.meta).foregroundStyle(Palette.bad)
              .fixedSize(horizontal: false, vertical: true)
              .accessibilityIdentifier("send-blocked-reason")
            Spacer(minLength: 0)
            if showsPermissionRecovery { permissionRecoveryControl }
          }
        } else if showsPermissionRecovery {
          HStack { Spacer(minLength: 0); permissionRecoveryControl }
        }
        if let modelSelectionIssue, onRestoreContext == nil { Text(modelSelectionIssue).font(Typography.meta).foregroundStyle(Palette.bad) }
        if draft.isReadingPhotos {
          Text(ConnectionCopy.readingPhotos).font(Typography.meta).foregroundStyle(Palette.dim)
        } else if let issue = draft.photoReadIssue ?? attachmentError {
          Text(issue).font(Typography.meta).foregroundStyle(Palette.bad)
        }
      }.padding(.horizontal, 10).padding(.bottom, 6)
    }
    .conversationArrival()
    .background {
      composerSurface
        .conversationElement(.composerSurface, source: transitionSource, revision: inputFocused ? "focused" : "blurred", snapshot: AnyView(composerSurface))
    }
    .overlay {
      if inputFocused {
        RoundedRectangle(cornerRadius: 21, style: .continuous).strokeBorder(Palette.accentSoft, lineWidth: 1).padding(-1)
      }
    }
    .shadow(color: .black.opacity(colorScheme == .dark ? 0.28 : 0.08), radius: 30, y: 10)
    .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: max(1, maxCount - attachments.count), matching: .images)
    .fileImporter(isPresented: $showFiles,
                  allowedContentTypes: [.image, .text, .sourceCode, .json, .xml],
                  allowsMultipleSelection: true) { result in
      if case let .success(urls) = result { importFiles(urls) }
      else if case let .failure(error) = result { attachmentError = error.localizedDescription }
    }
    .onChange(of: photoItems) { _, items in
      guard !items.isEmpty else { return }
      photoItems = []
      attachmentError = nil
      DraftPhotoRead.start(into: $draft, count: items.count,
                           read: { try await items[$0].loadTransferable(type: Data.self) },
                           encode: { DraftAttachment.compactJPEG($0, maxBytes: $1) })
    }
    .onAppear { if focusTicket != nil { inputFocused = true } }
    .onChange(of: focusTicket) { _, ticket in if ticket != nil { inputFocused = true } }
    .fullScreenCover(item: $previewing) { item in
      AttachmentImagePreview(item: item).zoomDestination(item.id, in: imageTransition)
    }
    .onChange(of: previewing?.id) { previous, current in
      if current == nil { previewSource = previous }
    }
  }

  private var composerSurface: some View {
    RoundedRectangle(cornerRadius: 20, style: .continuous).fill(Palette.panel)
      .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(inputFocused ? Palette.border2 : Palette.border))
  }

  private var slashMenu: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(ConnectionCopy.slashCommands).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.dim)
        Spacer()
        if slashCommandsLoading { ProgressView().controlSize(.mini) }
        if let onRefreshSlashCommands {
          Button(action: onRefreshSlashCommands) {
            Image(systemName: "arrow.clockwise").font(Typography.meta.weight(.semibold))
          }
          .buttonStyle(.plain).accessibilityLabel(ConnectionCopy.refreshSlashCommands)
        }
      }
      .padding(.horizontal, 11).padding(.vertical, 8)

      if !slashMatches.isEmpty {
        ForEach(slashMatches) { command in
          Button {
            draft.text = "/\(command.name) "
          } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text("/\(command.name)")
                .font(Typography.mono.weight(.semibold))
                .foregroundStyle(Palette.accentText)
              VStack(alignment: .leading, spacing: 2) {
                if !command.description.isEmpty {
                  Text(command.description).font(Typography.meta).foregroundStyle(Palette.fg).lineLimit(2)
                }
                if let hint = command.argumentHint, !hint.isEmpty {
                  Text(hint).font(Typography.mono).foregroundStyle(Palette.dim)
                }
              }
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 11).padding(.vertical, 8)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          if command.id != slashMatches.last?.id { Rectangle().fill(Palette.border3.opacity(0.7)).frame(height: 0.5) }
        }
      } else if !slashCommandsLoading {
        EmptyState(title: slashCommandsReason ?? (slashCommands.isEmpty ? ConnectionCopy.noProviderCommands : ConnectionCopy.noMatchingCommands(draft.text)),
                   symbol: nil, size: .menu, announce: !slashCommands.isEmpty && slashCommandsReason == nil)
          .padding(.horizontal, 11).padding(.bottom, 10)
      }
    }
    .background(Palette.main, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(Palette.border3))
  }

  private var attachmentPermissionMenu: some View {
    Menu {
      Section(ConnectionCopy.attachmentMenu) {
        Button { showPhotos = true } label: { Label(ConnectionCopy.photoLibrary, systemImage: Symbol.photo) }
          .disabled(draft.isReadingPhotos)
        Button { showFiles = true } label: { Label(ConnectionCopy.textOrCodeFile, systemImage: Symbol.file) }
      }
    } label: {
      Image(systemName: Symbol.plus)
        .font(Typography.rowTitle)
        .foregroundStyle(Palette.dim)
        .frame(width: 38, height: 38)
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain).disabled(disabled)
    .accessibilityLabel(ConnectionCopy.attachmentMenu)
  }

  @ViewBuilder private func contextControl(_ label: String) -> some View {
    if let onContext, !contextLocked {
      Button(action: onContext) {
        controlCapsule(label, symbol: ProviderSymbol.name(providerId ?? "")).zoomSource("provider", in: selectionTransition)
      }
        .buttonStyle(.plain).disabled(disabled)
        .accessibilityLabel(ConnectionCopy.composerAgent(label))
    } else {
      controlCapsule(label, symbol: contextLocked ? "lock.fill" : ProviderSymbol.name(providerId ?? ""))
        .accessibilityLabel(ConnectionCopy.lockedComposerAgent(label))
    }
  }

  @ViewBuilder private var sessionControl: some View {
    if let onRestoreContext {
      Button(ConnectionCopy.restoreSessionControls, action: onRestoreContext)
        .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
        .frame(minHeight: 44).disabled(disabled)
        .accessibilityIdentifier("restore-session-controls")
    } else {
      permissionControl
    }
  }

  private var permissionControl: some View {
    Menu {
      ForEach(permissionOptions, id: \.id) { option in
        Button {
          onPermission?(option.id)
        } label: {
          if option.id == selectedPermission { Label(option.label, systemImage: "checkmark") }
          else { Text(option.label) }
        }
      }
    } label: {
      HStack(spacing: 4) {
        Text(permissionLabel).lineLimit(1)
        Image(systemName: "chevron.up.chevron.down").font(Typography.meta.weight(.semibold))
      }
      .font(Typography.meta.weight(.medium))
      .foregroundStyle(permissionInvalid ? Palette.bad : Palette.dim)
      .padding(.horizontal, 9).frame(minHeight: 32)
      .background(permissionInvalid ? Palette.bad.opacity(0.12) : Palette.subtle, in: Capsule())
      .overlay(Capsule().strokeBorder(permissionInvalid ? Palette.bad : Palette.border3,
                                     lineWidth: permissionInvalid ? 1.5 : 1))
      .fixedSize(horizontal: true, vertical: false)
      .frame(minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled || permissionOptions.isEmpty)
    .accessibilityLabel(ConnectionCopy.permissionMenu(permissionLabel))
    .accessibilityValue(permissionLabel)
    .accessibilityIdentifier("permission-control")
  }

  private var permissionSupported: Bool {
    permissionOptions.contains(where: { $0.id == selectedPermission })
  }

  private var permissionInvalid: Bool {
    permissionIssue != nil || (!permissionOptions.isEmpty && !permissionSupported)
  }

  private var showsPermissionRecovery: Bool {
    !disabled && onRestoreContext == nil && permissionInvalid && !permissionOptions.isEmpty
  }

  private var permissionRecoveryControl: some View {
    PermissionRecoveryControl(options: permissionOptions) { onPermission?($0) }
  }

  @ViewBuilder private var keyboardControl: some View {
    if inputFocused {
      Button { inputFocused = false } label: {
        Image(systemName: "keyboard.chevron.compact.down").font(Typography.rowTitle)
          .foregroundStyle(Palette.dim).frame(width: 44, height: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel(ConnectionCopy.hideKeyboard)
    }
  }

  @ViewBuilder private var sendControl: some View {
    if !draft.isReadingPhotos {
      sendButton
    } else {
      Button {
        for read in draft.photoReads.values { read.cancel() }
      } label: {
        HStack(spacing: 5) {
          ProgressView().controlSize(.small)
          Text(ConnectionCopy.cancel).font(Typography.meta.weight(.semibold))
        }
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(ConnectionCopy.cancelReadingPhotos)
      .accessibilityValue(ConnectionCopy.readingPhotos)
      .accessibilityIdentifier("reading-photos")
    }
  }

  private var sendButton: some View {
    // Stop lives in the session status strip, so send never changes meaning.
    Button {
      guard photoItems.isEmpty, !draft.isReadingPhotos else { return }
      onSend()
    } label: {
      Image(systemName: Symbol.send).font(Typography.rowTitle.weight(.semibold))
        .foregroundStyle(disabled || sendDisabled ? Palette.dim2 : Palette.main)
        .frame(width: 34, height: 34)
        .background(disabled || sendDisabled ? Palette.panel3 : Palette.fg, in: Circle())
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain).disabled(disabled || sendDisabled)
    .accessibilityIdentifier("send-button")
    .accessibilityLabel(sendBlockReason.map(ConnectionCopy.sendBlocked) ?? ConnectionCopy.sendMessage)
  }

  private var hasModelControl: Bool {
    onRestoreContext == nil && (!modelOptions.isEmpty || !effortOptions.isEmpty || selectedModelId != nil || selectedEffort != nil)
  }

  private var modelEffortControl: some View {
    Button { showModelEffort = true } label: {
      HStack(spacing: 4) {
        Text(modelLabel).lineLimit(1)
        if !effortOptions.isEmpty || selectedEffort != nil { Text(effortLabel).foregroundStyle(Palette.dim2) }
        Image(systemName: "chevron.down").font(Typography.meta.weight(.semibold))
      }
      .font(Typography.meta).foregroundStyle(Palette.fg)
      .frame(minHeight: 44).contentShape(Rectangle())
      .background(showModelEffort ? Palette.hover : .clear, in: RoundedRectangle(cornerRadius: 10))
      .animation(Motion.animation(.select, reduceMotion: reduceMotion), value: showModelEffort)
    }
    .buttonStyle(.plain).disabled(disabled)
    .accessibilityLabel(ConnectionCopy.modelAndEffort(modelLabel, effortLabel))
    .accessibilityIdentifier("model-effort-control")
    .popover(isPresented: $showModelEffort) {
      ModelEffortPopover(modelOptions: modelOptions, selectedModelId: selectedModelId,
                         effortOptions: effortOptions, selectedEffort: selectedEffort,
                         onModel: onModel, onEffort: onEffort)
    }
  }

  private func controlCapsule(_ label: String, symbol: String) -> some View {
    HStack(spacing: 6) {
      Image(systemName: symbol).foregroundStyle(symbol == Symbol.folder ? Palette.dim : Palette.provider(providerId ?? ""))
      Text(label).foregroundStyle(Palette.fg).lineLimit(1)
    }
    .font(Typography.rowTitle.weight(.medium)).padding(.horizontal, 10).frame(minHeight: 36)
    .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(Palette.border3))
    .frame(minHeight: 44).contentShape(Rectangle())
  }

  private var permissionLabel: String {
    permissionOptions.first(where: { $0.id == selectedPermission })?.label ?? ConnectionCopy.defaultApproval
  }

  // Explicit switch offered next to the blocked reason. Never selects a permission
  // on its own: the user's tap is what authorizes full access.

  private var modelLabel: String {
    guard let selectedModelId else { return ConnectionCopy.automaticModel }
    return modelOptions.first(where: { $0.selectionId == selectedModelId })?.label ?? selectedModelId
  }

  private var effortLabel: String {
    guard let selectedEffort else { return ConnectionCopy.defaultEffort }
    return effortOptions.first(where: { $0.id == selectedEffort })?.label ?? selectedEffort
  }


}

// One-tap explicit permission switch shown beside the unsupported-permission
// notice. The user's tap calls choosePermission; nothing is auto-selected.
struct PermissionRecoveryControl: View {
  let options: [G0Transport.RunControlOption]
  let onSelect: (String) -> Void

  var body: some View {
    if options.count == 1, let only = options.first {
      Button { onSelect(only.id) } label: {
        Text(ConnectionCopy.switchPermission(only.label))
          .font(Typography.meta.weight(.semibold)).lineLimit(1)
          .foregroundStyle(Palette.onAccent)
          .padding(.horizontal, 10).frame(minHeight: 32)
          .background(Palette.accentFill, in: Capsule())
          .fixedSize(horizontal: true, vertical: false)
          .frame(minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("permission-recovery-button")
    } else if options.count > 1 {
      Menu {
        ForEach(options, id: \.id) { option in
          Button(option.label) { onSelect(option.id) }
        }
      } label: {
        HStack(spacing: 4) {
          Text(ConnectionCopy.choosePermission).lineLimit(1)
          Image(systemName: "chevron.down").font(Typography.meta.weight(.semibold))
        }
        .font(Typography.meta.weight(.semibold))
        .foregroundStyle(Palette.accentText)
        .padding(.horizontal, 10).frame(minHeight: 32)
        .background(Palette.subtle, in: Capsule())
        .overlay(Capsule().strokeBorder(Palette.border2))
        .fixedSize(horizontal: true, vertical: false)
        .frame(minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("permission-recovery-menu")
    }
  }
}
