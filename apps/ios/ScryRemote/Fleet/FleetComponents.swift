import SwiftUI

// Shared presentation for Fleet screens: the write-outcome banner, cards and
// the explicit failure/unsupported states that never pretend to be empty data.

struct FleetNoticeBanner: View {
  let store: FleetStore
  var onRetrySuccess: (() -> Void)? = nil
  @State private var retrying = false
  @State private var releaseTarget: FleetStore.PendingWrite?

  private struct Content {
    let icon: String
    let tint: Color
    let title: String
    let detail: String?
    let technical: String?
    let canRetry: Bool
    let canDismiss: Bool
    let pending: FleetStore.PendingWrite?
  }

  private var content: Content? {
    switch store.notice {
    case let .success(message):
      return Content(icon: "checkmark.circle", tint: Palette.ok, title: message, detail: nil, technical: nil,
                     canRetry: false, canDismiss: true, pending: nil)
    case let .run(run, action):
      let name = store.schedules.value?.first(where: { $0.id == run.scheduleId })?.name
      let message = FleetPresentation.runNotice(run, action: action, scheduleName: name)
      let icon: String
      switch run.status {
      case .succeeded: icon = "checkmark.circle"
      case .failed: icon = "exclamationmark.triangle"
      case .stopped: icon = "stop.circle"
      case .skipped: icon = "forward.end.circle"
      case .unknown: icon = "questionmark.circle"
      case .pending, .starting, .running: icon = "clock"
      }
      return Content(icon: icon, tint: FleetTint.run(run.status), title: message.title, detail: message.detail,
                     technical: run.status == .failed ? run.error : nil, canRetry: false, canDismiss: true, pending: nil)
    case let .failed(message, code):
      return Content(icon: "exclamationmark.triangle", tint: Palette.bad, title: FleetCopy.actionFailedTitle,
                     detail: message, technical: code, canRetry: false, canDismiss: true, pending: nil)
    case let .unknown(pending, detail):
      return Content(icon: "questionmark.circle", tint: Palette.warn, title: FleetCopy.writeUnknown,
                     detail: FleetCopy.writeUnknownDetail, technical: detail, canRetry: true, canDismiss: true,
                     pending: pending)
    case let .released(detail):
      return Content(icon: "info.circle", tint: Palette.accent, title: FleetCopy.writeReleasedTitle,
                     detail: detail, technical: nil, canRetry: false, canDismiss: true, pending: nil)
    case nil:
      return nil
    }
  }

  var body: some View {
    Group {
      if let pending = store.writeInFlight {
        HStack(spacing: 8) {
          ProgressView().controlSize(.mini)
          Text(FleetCopy.pendingLabel).font(Typography.meta).foregroundStyle(Palette.dim)
          Spacer(minLength: 0)
        }
        .padding(.vertical, 10).padding(.horizontal, 12)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, 16)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet-write-pending")
        .accessibilityValue(pending.clientRequestId)
      } else if let content {
        banner(content)
      } else if let unresolved = store.activeUnresolvedWrite {
        banner(Content(icon: "questionmark.circle", tint: Palette.warn, title: FleetCopy.writeUnknown,
                       detail: FleetCopy.writeUnknownDetail, technical: nil, canRetry: true, canDismiss: false,
                       pending: unresolved))
      }
    }
    .confirmationDialog(FleetCopy.releaseUnknownTitle, isPresented: releasePresented, titleVisibility: .visible,
                        presenting: releaseTarget) { pending in
      Button(FleetCopy.releaseUnknownConfirm) {
        releaseTarget = nil
        _ = store.releaseUnresolvedWrite(pending)
      }
      Button(FleetCopy.cancel, role: .cancel) { releaseTarget = nil }
    } message: { _ in
      Text(FleetCopy.releaseUnknownBody)
    }
  }

  private var releasePresented: Binding<Bool> {
    Binding(get: { releaseTarget != nil }, set: { if !$0 { releaseTarget = nil } })
  }

  private func banner(_ content: Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: content.icon).font(Typography.reply.weight(.medium))
          .foregroundStyle(content.tint).padding(.top, 1).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text(content.title).font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
            .fixedSize(horizontal: false, vertical: true)
          if let detail = content.detail {
            Text(detail).font(Typography.meta).foregroundStyle(Palette.dim)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let technical = content.technical, !technical.isEmpty {
            Text(technical).font(Typography.codeBlock).foregroundStyle(Palette.dim2).lineLimit(3)
          }
        }
        Spacer(minLength: 0)
        if content.canDismiss {
          Button { store.dismissNotice() } label: {
            Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.dim)
              .frame(width: 32, height: 32).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(FleetCopy.dismiss)
        }
      }
      if content.canRetry || content.pending != nil {
        HStack(spacing: 8) {
          if content.canRetry {
            Button {
              Task {
                retrying = true
                let outcome = await store.retryUnresolvedWrite()
                retrying = false
                if outcome == .succeeded { onRetrySuccess?() }
              }
            } label: {
              HStack(spacing: 6) {
                if retrying { ProgressView().controlSize(.mini) }
                Text(FleetCopy.retry).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.onAccent)
              }
              .padding(.horizontal, 12).frame(minHeight: 36)
              .background(Palette.accentFill, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(retrying || store.writeInFlight != nil)
            .accessibilityIdentifier("fleet-retry")
          }
          if let pending = content.pending {
            FleetActionButton(title: FleetCopy.releaseUnknown,
                              disabled: retrying || store.writeInFlight != nil) {
              releaseTarget = pending
            }
            .accessibilityIdentifier("fleet-release-unknown")
          }
        }
      }
    }
    .padding(12)
    .background(content.tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(content.tint.opacity(0.35), lineWidth: 1))
    .padding(.horizontal, 16)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("fleet-notice")
  }
}

struct FleetCard<Content: View>: View {
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(alignment: .leading, spacing: 8, content: content)
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Palette.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.border, lineWidth: 1))
  }
}

struct FleetStatusPill: View {
  let text: String
  let tint: Color

  var body: some View {
    Text(text).font(Typography.meta.weight(.semibold)).foregroundStyle(tint)
      .padding(.horizontal, 8).frame(minHeight: 24)
      .background(tint.opacity(0.14), in: Capsule())
      .fixedSize()
  }
}

struct FleetDetailRow: View {
  let label: String
  let value: String

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(label).font(Typography.meta).foregroundStyle(Palette.dim2).frame(width: 72, alignment: .leading)
      Text(value).font(Typography.meta).foregroundStyle(Palette.dim).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
  }
}

struct FleetActionButton: View {
  let title: String
  var symbol: String? = nil
  var tint: Color = Palette.fg
  var prominent = false
  var busy = false
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button {
      guard !disabled, !busy else { return }
      action()
    } label: {
      HStack(spacing: 5) {
        if busy {
          ProgressView().controlSize(.mini)
        } else if let symbol {
          Image(systemName: symbol).font(.system(size: 12, weight: .semibold))
        }
        Text(title).font(Typography.meta.weight(.semibold))
      }
      .foregroundStyle(prominent ? Palette.onAccent : tint)
      .padding(.horizontal, 12).frame(minHeight: 36)
      .background(prominent ? AnyShapeStyle(Palette.accentFill) : AnyShapeStyle(Palette.panel2), in: Capsule())
      .overlay(Capsule().strokeBorder(prominent ? Color.clear : Palette.border, lineWidth: 1))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled || busy)
    .opacity(disabled ? 0.45 : 1)
  }
}

struct FleetFailureEmpty: View {
  let failure: FleetFailure
  var busy = false
  let retry: () -> Void
  var compact = false

  var body: some View {
    if failure.isUnsupported {
      EmptyState(title: FleetCopy.unsupportedTitle, detail: FleetCopy.unsupportedDetail,
                 symbol: "clock.badge.exclamationmark", size: compact ? .card : .page,
                 action: .init(label: FleetCopy.retry, refresh: true, busy: busy, perform: retry))
    } else {
      switch failure.kind {
      case .unpaired:
        EmptyState(title: FleetCopy.unpairedTitle, detail: FleetCopy.unpairedDetail, symbol: "link.badge.plus",
                   size: compact ? .card : .page, action: .init(label: FleetCopy.retry, refresh: true, busy: busy, perform: retry))
      case .offline:
        EmptyState(title: FleetCopy.offlineTitle, detail: FleetCopy.offlineDetail, symbol: "wifi.exclamationmark",
                   size: compact ? .card : .page, action: .init(label: FleetCopy.retry, refresh: true, busy: busy, perform: retry))
      case .invalidReply:
        EmptyState(title: FleetCopy.invalidReply, symbol: "exclamationmark.triangle",
                   size: compact ? .card : .page, action: .init(label: FleetCopy.retry, refresh: true, busy: busy, perform: retry))
      default:
        EmptyState(title: failure.message, detail: failure.detail, symbol: "exclamationmark.triangle",
                   size: compact ? .card : .page, action: .init(label: FleetCopy.retry, refresh: true, busy: busy, perform: retry))
      }
    }
  }
}

struct FleetRefreshFailureBanner: View {
  let failure: FleetFailure
  let retry: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Image(systemName: "exclamationmark.triangle").font(Typography.meta).foregroundStyle(Palette.warnText).padding(.top, 1)
      VStack(alignment: .leading, spacing: 3) {
        Text(FleetCopy.refreshFailed).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.fg)
        Text(failure.message).font(Typography.meta).foregroundStyle(Palette.dim).fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
      Button(FleetCopy.retry, action: retry)
        .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
        .frame(minHeight: 32)
        .buttonStyle(.plain)
    }
    .padding(10)
    .background(Palette.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .padding(.horizontal, 16)
  }
}

struct FleetProvenanceLine: View {
  let host: String

  var body: some View {
    Text("\(FleetCopy.provenanceHost) · \(host)")
      .font(.system(size: 11)).foregroundStyle(Palette.dim2)
      .padding(.horizontal, 16)
      .accessibilityLabel("\(FleetCopy.provenanceHost)，\(host)")
  }
}

enum FleetTint {
  static func state(_ state: ScheduleState) -> Color {
    switch state {
    case .active: return Palette.ok
    case .paused: return Palette.warn
    case .completed: return Palette.dim2
    }
  }

  static func run(_ status: FleetRunStatus) -> Color {
    switch status {
    case .succeeded: return Palette.ok
    case .failed: return Palette.bad
    case .running, .starting: return Palette.accent
    case .pending: return Palette.dim
    case .stopped, .skipped: return Palette.warn
    case .unknown: return Palette.warn
    }
  }

  static func severity(_ severity: String, read: Bool) -> Color {
    if read { return Palette.dim2 }
    switch severity {
    case "failure": return Palette.bad
    case "warning": return Palette.warn
    case "success": return Palette.ok
    default: return Palette.accent
    }
  }
}
