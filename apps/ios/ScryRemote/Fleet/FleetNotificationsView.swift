import SwiftUI

// The notification center for schedule runs and Agent notices. Reading is a
// host read; marking read is a host write, and an unconfirmed write stays
// retryable instead of being treated as done.
struct FleetNotificationsView: View {
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store
  @State private var sessionTarget: FleetHistoryView.SessionTarget?

  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var hostLabel: String {
    if let relay = targets.selectedStore.hostLabel, !relay.isEmpty { return "\(scope.label) · \(relay)" }
    return scope.label
  }
  private var loadKey: String { "\(scope.id)|\(store.notificationsUnreadOnly)" }
  private var hasLoadedUnread: Bool {
    (store.notifications.value ?? []).contains(where: \.isUnread)
  }

  var body: some View {
    VStack(spacing: 0) {
      RemoteHeader(title: FleetCopy.notificationsTitle, subtitle: scope.label, backAction: { model.goBack() }) {
        PlainIcon(symbol: "arrow.clockwise", label: FleetCopy.refresh,
                  disabled: store.notificationsRefreshing || store.notifications.isLoading) {
          Task { await store.loadNotifications(keepVisible: true) }
        }
        .accessibilityIdentifier("fleet-notifications-refresh")
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          FleetNoticeBanner(store: store)
          FleetProvenanceLine(host: hostLabel)
          controls
          if case let .loaded(_) = store.notifications {
            Text(store.confirmedUnread.map(FleetCopy.unreadSummary) ?? FleetCopy.unreadUnavailable)
              .font(Typography.meta).foregroundStyle(Palette.dim)
              .padding(.horizontal, 16)
          }
          if let failure = store.notificationsRefreshFailure {
            FleetRefreshFailureBanner(failure: failure) {
              Task { await store.loadNotifications(keepVisible: true) }
            }
          }
          notificationsContent
        }
        .padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
      .refreshable { await store.loadNotifications(keepVisible: true) }
    }
    .background(Palette.main)
    .task(id: loadKey) {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      await store.loadNotifications()
    }
    .sheet(item: $sessionTarget) { target in
      FleetSessionView(sessionKey: target.sessionKey, machineId: target.machineId, title: target.title)
        .presentationDetents([.large])
    }
  }

  private var controls: some View {
    VStack(spacing: 8) {
      Picker(FleetCopy.notificationsTitle,
             selection: Binding(get: { store.notificationsUnreadOnly },
                                set: { store.notificationsUnreadOnly = $0 })) {
        Text(FleetCopy.filterAll).tag(false)
        Text(FleetCopy.filterUnread).tag(true)
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("fleet-notifications-filter")
      HStack {
        Spacer(minLength: 0)
        FleetActionButton(title: FleetCopy.markLoadedRead, symbol: "checkmark.circle",
                          disabled: store.isWriteBlocked || !hasLoadedUnread) {
          Task { _ = await store.markAllLoadedNotificationsRead() }
        }
        .accessibilityIdentifier("fleet-mark-all-read")
      }
    }
    .padding(.horizontal, 16)
  }

  @ViewBuilder private var notificationsContent: some View {
    switch store.notifications {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingNotifications, count: 5, rowHeight: 88, detail: true)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadNotifications() }
      }
      .padding(.top, 6)
    case let .loaded(list):
      if list.isEmpty {
        if store.notificationsUnreadOnly {
          EmptyState(title: FleetCopy.unreadOnlyEmpty, symbol: "bell.slash", size: .page)
        } else {
          EmptyState(title: FleetCopy.notificationsEmpty, detail: FleetCopy.notificationsEmptyDetail,
                     symbol: Symbol.bell, size: .page)
        }
      } else {
        LazyVStack(spacing: 10) {
          ForEach(list) { notification in
            notificationCard(notification)
          }
          pagination
        }
        .padding(.horizontal, 16)
      }
    }
  }

  private func notificationCard(_ notification: FleetNotification) -> some View {
    FleetCard {
      HStack(alignment: .top, spacing: 8) {
        Circle().fill(FleetTint.severity(notification.severity, read: !notification.isUnread))
          .frame(width: 8, height: 8).padding(.top, 5).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          Text(notification.title)
            .font(Typography.rowTitle.weight(notification.isUnread ? .semibold : .regular))
            .foregroundStyle(Palette.fg).fixedSize(horizontal: false, vertical: true)
          if !notification.body.isEmpty {
            Text(notification.body).font(Typography.meta).foregroundStyle(Palette.dim)
              .fixedSize(horizontal: false, vertical: true)
          }
          Text("\(FleetPresentation.notificationKind(notification.kind)) · \(FleetPresentation.severity(notification.severity)) · \(FleetPresentation.date(notification.createdAt))")
            .font(.system(size: 11)).foregroundStyle(Palette.dim2)
            .fixedSize(horizontal: false, vertical: true)
          if let scheduleId = notification.scheduleId {
            Text(scheduleLine(scheduleId)).font(.system(size: 11)).foregroundStyle(Palette.dim2)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer(minLength: 0)
        if notification.isUnread {
          FleetStatusPill(text: FleetCopy.unreadBadge, tint: Palette.accent)
        }
      }
      HStack(spacing: 8) {
        if notification.isUnread {
          FleetActionButton(title: FleetCopy.markRead, symbol: "envelope.open",
                            disabled: store.isWriteBlocked) {
            Task { _ = await store.markNotificationsRead(ids: [notification.id]) }
          }
          .accessibilityIdentifier("fleet-mark-read-\(notification.id)")
        }
        if notification.sessionKey != nil {
          FleetActionButton(title: FleetCopy.resultSessionOpen, symbol: Symbol.bubble,
                            tint: Palette.accentText) {
            openSession(notification)
          }
          .accessibilityIdentifier("fleet-notification-session-\(notification.id)")
        }
        Spacer(minLength: 0)
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("fleet-notification-\(notification.id)")
  }

  private func scheduleLine(_ scheduleId: String) -> String {
    let name = store.schedules.value?.first(where: { $0.id == scheduleId })?.name
    return "\(FleetCopy.notificationSchedule(name)) · \(scheduleId)"
  }

  private func openSession(_ notification: FleetNotification) {
    guard let sessionKey = notification.sessionKey else { return }
    if notification.isUnread && !store.isWriteBlocked {
      Task { _ = await store.markNotificationsRead(ids: [notification.id]) }
    }
    let title = store.schedules.value?.first(where: { $0.id == notification.scheduleId })?.name
    sessionTarget = FleetHistoryView.SessionTarget(sessionKey: sessionKey, machineId: nil, title: title)
  }

  @ViewBuilder private var pagination: some View {
    if store.notificationsLoadingMore {
      ProgressView().controlSize(.small).padding(.vertical, 8).frame(maxWidth: .infinity)
    } else if let failure = store.notificationsMoreFailure {
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadMoreNotifications() }
      }
    } else if store.notificationsNextCursor != nil {
      Button {
        Task { await store.loadMoreNotifications() }
      } label: {
        Text(FleetCopy.loadMore).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
    }
  }
}
