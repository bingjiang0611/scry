import SwiftUI
import RemoteTransport

// Project and Provider pickers are shared by the new-task screen and the home
// composer. Both read only host-authorized data; the phone never invents a
// folder or a provider the Mac did not offer.
struct SelectionSheet<Content: View>: View {
  let title: String
  let subtitle: String
  var refreshLabel = ConnectionCopy.refresh
  let onRefresh: () -> Void
  @ViewBuilder let content: () -> Content
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView { content().padding(.horizontal, 16).padding(.top, 8) }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button(ConnectionCopy.cancel) { dismiss() } }
          ToolbarItem(placement: .primaryAction) { Button(refreshLabel, action: onRefresh) }
        }
        .safeAreaInset(edge: .top) {
          Text(subtitle).font(.system(size: 11)).foregroundStyle(Palette.dim)
            .frame(maxWidth: .infinity).padding(.vertical, 8).background(Palette.panel2)
        }
    }
    .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
  }
}

struct FolderBrowseRow: View {
  let ref: G0Transport.RunProjectRef
  let selected: Bool
  let onOpen: () -> Void
  var transition: Namespace.ID?

  var body: some View {
    Button(action: onOpen) {
      HStack(spacing: 12) {
        Image(systemName: Symbol.folder).font(.system(size: 16)).foregroundStyle(Palette.dim).frame(width: 22)
        VStack(alignment: .leading, spacing: 3) {
          Text(ref.label).font(.system(size: 16, weight: .medium)).foregroundStyle(Palette.fg).lineLimit(2)
            .directoryTitle(ref.path, in: transition)
          Text(ref.path).font(.system(size: 11)).foregroundStyle(Palette.dim).lineLimit(2)
        }
        Spacer()
        if selected { Image(systemName: Symbol.check).font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.accent) }
        Image(systemName: Symbol.chevron).font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.dim2)
      }
      .frame(minHeight: 58).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .overlay(alignment: .bottom) { Rectangle().fill(Palette.border).frame(height: 1) }
  }
}

struct SelectionRow: View {
  let title: String
  let detail: String
  let selected: Bool
  let action: () -> Void
  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          Text(title).font(.system(size: 16, weight: .medium)).foregroundStyle(Palette.fg)
          Text(detail).font(.system(size: 11)).foregroundStyle(Palette.dim).lineLimit(2)
        }
        Spacer()
        if selected { Image(systemName: Symbol.check).font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.accent) }
      }
      .frame(minHeight: 56).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityValue(selected ? "已选" : "未选")
    .accessibilityAddTraits(selected ? .isSelected : [])
    .overlay(alignment: .bottom) { Rectangle().fill(Palette.border).frame(height: 1) }
  }
}

struct ProjectPickerSheet: View {
  @Environment(RemoteRunStore.self) var run
  @Environment(\.dismiss) private var dismiss
  let onChoose: (G0Transport.RunProjectRef) -> Void
  @Namespace private var directoryTransition
  @State private var pendingDirectory: G0Transport.RunProjectRef?
  @State private var retrying = false
  @State private var loadingTimedOut = false
  @State private var timeoutTicket = 0
  @State private var timeoutTask: Task<Void, Never>?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var hostUnverified: Bool { !run.hasConnection || run.reachable == false }

  private func cancelTimeout() {
    timeoutTicket += 1
    timeoutTask?.cancel()
    timeoutTask = nil
  }

  private func scheduleTimeout() {
    cancelTimeout()
    let ticket = timeoutTicket
    timeoutTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(12))
      guard !Task.isCancelled, ticket == timeoutTicket, case .loading = run.directories else { return }
      loadingTimedOut = true
      retrying = false
      timeoutTask = nil
    }
  }

  private func retryRead() {
    loadingTimedOut = false
    retrying = true
    browse(pendingDirectory)
    if case .loading = run.directories { scheduleTimeout() } else { retrying = false }
  }

  private func browse(_ directory: G0Transport.RunProjectRef?) {
    withAnimation(Motion.animation(.page, reduceMotion: reduceMotion)) {
      pendingDirectory = directory
      run.loadDirectories(path: directory?.path)
    }
  }

  @ViewBuilder private var readingPlaceholder: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let pendingDirectory {
        // Requested directory, not a successful listing. Match the real
        // heading's inset; selection stays unavailable until the host replies.
        Color.clear.frame(height: 44).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          Text(pendingDirectory.label).font(.system(size: 19, weight: .semibold)).foregroundStyle(Palette.fg)
            .directoryTitle(pendingDirectory.path, in: directoryTransition)
          Text(pendingDirectory.path).font(.system(size: 11)).foregroundStyle(Palette.dim).lineLimit(3)
        }.padding(.vertical, 12)
      }
      PlaceholderRows(label: ConnectionCopy.readingFolders, count: 5, rowHeight: 58, detail: true, horizontalPadding: 0)
    }
  }

  private var readFailure: some View {
    EmptyState(title: ConnectionCopy.foldersUnreadable, detail: ConnectionCopy.foldersUnreadableDetail,
               symbol: "exclamationmark.triangle", action: .init(label: ConnectionCopy.readAgain, refresh: true,
               busy: retrying && !loadingTimedOut, perform: retryRead)).frame(minHeight: 290)
  }

  var body: some View {
    SelectionSheet(title: ConnectionCopy.chooseFolderTitle, subtitle: ConnectionCopy.chooseFolderSubtitle,
                   refreshLabel: ConnectionCopy.refreshFolders, onRefresh: {
      if case let .loaded(listing) = run.directories { browse(listing.current) }
      else if !retrying { retryRead() }
    }) {
      switch run.directories {
      case .idle:
        // `.idle` means nothing was requested yet: open the sheet and start the
        // first read. Rendering the placeholder without issuing a request left the
        // list on "读取文件夹…" forever.
        if hostUnverified {
          readFailure
            .task { if case .idle = run.directories { run.loadDirectories() } }
        } else {
          readingPlaceholder
            .task { if case .idle = run.directories { run.loadDirectories() } }
        }
      case .loading:
        if retrying || loadingTimedOut || hostUnverified { readFailure } else { readingPlaceholder }
      case let .loaded(listing):
        VStack(alignment: .leading, spacing: 0) {
          if let current = listing.current {
            Button { browse(listing.parent) } label: {
              HStack(spacing: 9) {
                Image(systemName: "chevron.left").font(.system(size: 12, weight: .semibold))
                Text(listing.parent?.label ?? ConnectionCopy.authorizedProjects).font(.system(size: 14, weight: .medium))
                  .foregroundStyle(Palette.accentText)
                  .directoryTitle(listing.parent?.path, in: directoryTransition)
                Spacer()
              }
              .foregroundStyle(Palette.accent).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 4) {
              Text(current.label).font(.system(size: 19, weight: .semibold)).foregroundStyle(Palette.fg)
                .directoryTitle(current.path, in: directoryTransition)
              Text(current.path).font(.system(size: 11)).foregroundStyle(Palette.dim).lineLimit(3)
              Button {
                onChoose(current)
                dismiss()
              } label: {
                Text(ConnectionCopy.chooseThisFolder).font(.system(size: 15, weight: .medium))
                  .foregroundStyle(Palette.fg).frame(maxWidth: .infinity, minHeight: 44)
                  .background(Palette.main, in: RoundedRectangle(cornerRadius: 6))
                  .overlay(RoundedRectangle(cornerRadius: 6).stroke(Palette.border))
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain).padding(.top, 8)
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 12)

            Text(ConnectionCopy.subfolders).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.dim)
              .padding(.top, 8).padding(.bottom, 4)
            if listing.directories.isEmpty {
              EmptyState(title: ConnectionCopy.noSubfolders, symbol: nil, size: .row)
            } else {
              ForEach(listing.directories, id: \.path) { ref in
                FolderBrowseRow(ref: ref, selected: run.chosen?.path == ref.path,
                                onOpen: { browse(ref) }, transition: directoryTransition)
              }
            }
          } else if listing.directories.isEmpty {
            EmptyState(title: ConnectionCopy.noAuthorizedProjects, detail: ConnectionCopy.noAuthorizedProjectsDetail,
                       symbol: nil, picture: AnyView(EmptyStatePreview(scene: .lockedProjects)),
                       action: .init(label: ConnectionCopy.back, perform: { dismiss() }))
          } else {
            ForEach(listing.directories, id: \.path) { ref in
              FolderBrowseRow(ref: ref, selected: run.chosen?.path == ref.path,
                              onOpen: { browse(ref) }, transition: directoryTransition)
            }
          }
        }
      case .denied:
        EmptyState(title: ConnectionCopy.folderAccessDenied, detail: ConnectionCopy.workspaceAccessDetail,
                   symbol: nil, picture: AnyView(EmptyStatePreview(scene: .lockedProjects)),
                   action: .init(label: ConnectionCopy.back, perform: { browse(nil) }))
          .frame(minHeight: 290)
      case .failed:
        readFailure
      }
    }
    .onAppear {
      // A preloaded request may already be in flight before the sheet opens.
      if case .loading = run.directories { scheduleTimeout() }
    }
    .onDisappear { cancelTimeout() }
    .onChange(of: run.directories) { _, state in
      if case .loading = state {
        scheduleTimeout()
      } else {
        cancelTimeout()
        retrying = false
        loadingTimedOut = false
      }
    }
  }
}

private struct DirectoryTitle: ViewModifier {
  let path: String?
  let namespace: Namespace.ID?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @ViewBuilder func body(content: Content) -> some View {
    if let path, let namespace, !reduceMotion {
      content.matchedGeometryEffect(id: path, in: namespace).transition(Motion.none)
    } else { content }
  }
}

private extension View {
  func directoryTitle(_ path: String?, in namespace: Namespace.ID?) -> some View {
    modifier(DirectoryTitle(path: path, namespace: namespace))
  }
}

struct ProviderPickerSheet: View {
  @Environment(RemoteRunStore.self) var run
  @Environment(\.dismiss) private var dismiss
  let onChoose: (G0Transport.RunProviderRef) -> Void
  @State private var retrying = false
  @State private var loadingTimedOut = false
  @State private var timeoutTicket = 0
  @State private var timeoutTask: Task<Void, Never>?

  private var hostUnverified: Bool { !run.hasConnection || run.reachable == false }

  private func cancelTimeout() {
    timeoutTicket += 1
    timeoutTask?.cancel()
    timeoutTask = nil
  }

  private func scheduleTimeout() {
    cancelTimeout()
    let ticket = timeoutTicket
    timeoutTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(12))
      guard !Task.isCancelled, ticket == timeoutTicket, case .loading = run.providers else { return }
      loadingTimedOut = true
      retrying = false
      timeoutTask = nil
    }
  }

  private func retryRead() {
    loadingTimedOut = false
    retrying = true
    run.loadProviders(force: true)
    if case .loading = run.providers { scheduleTimeout() } else { retrying = false }
  }

  private var readFailure: some View {
    EmptyState(title: ConnectionCopy.providersUnreadable, detail: ConnectionCopy.providersUnreadableDetail,
               symbol: "exclamationmark.triangle", action: .init(label: ConnectionCopy.refreshProviders, refresh: true,
               busy: retrying && !loadingTimedOut, perform: retryRead)).frame(minHeight: 224)
  }

  private var readingPlaceholder: some View {
    PlaceholderRows(label: ConnectionCopy.readingProviders, count: 4, rowHeight: 56, icon: false, detail: true, horizontalPadding: 0)
  }

  var body: some View {
    SelectionSheet(title: ConnectionCopy.chooseProviderTitle, subtitle: ConnectionCopy.chooseProviderSubtitle,
                   refreshLabel: ConnectionCopy.refreshProviders,
                   onRefresh: { if !retrying { retryRead() } }) {
      switch run.providers {
      case .idle:
        if hostUnverified {
          readFailure
            .task { if case .idle = run.providers { run.loadProviders() } }
        } else {
          readingPlaceholder
            .task { if case .idle = run.providers { run.loadProviders() } }
        }
      case .loading:
        if retrying || loadingTimedOut || hostUnverified { readFailure } else { readingPlaceholder }
      case let .loaded(list):
        VStack(spacing: 0) {
          ForEach(list, id: \.selectionId) { ref in
            SelectionRow(title: ref.label,
                         detail: [ref.id.uppercased(), ref.agentProfileId].compactMap { $0 }.joined(separator: " · "),
                         selected: run.chosenProvider?.id == ref.id && run.chosenProvider?.agentProfileId == ref.agentProfileId) {
              onChoose(ref)
              dismiss()
            }
          }
        }
      case .empty:
        EmptyState(title: ConnectionCopy.noProviders, detail: ConnectionCopy.noProvidersDetail, symbol: Symbol.agent,
                   action: .init(label: ConnectionCopy.refreshProviders, refresh: true,
                                busy: retrying && !loadingTimedOut, perform: retryRead))
      case .failed:
        readFailure
      }
    }
    .onAppear {
      // A preloaded request may already be in flight before the sheet opens.
      if case .loading = run.providers { scheduleTimeout() }
    }
    .onDisappear { cancelTimeout() }
    .onChange(of: run.providers) { _, state in
      if case .loading = state {
        scheduleTimeout()
      } else {
        cancelTimeout()
        retrying = false
        loadingTimedOut = false
      }
    }
  }
}

extension G0Transport.RunProviderRef {
  // Multiple profiles share a provider ID; SwiftUI row identity must not.
  var selectionId: String { id + "\u{1f}" + (agentProfileId ?? "") }
}
