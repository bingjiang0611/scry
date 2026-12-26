import SwiftUI
import RemoteTransport

// A fingerprint confirms proof, not pairing. Wait for the Mac to issue a grant.
struct PairView: View {
  @EnvironmentObject var model: AppModel
  @Environment(RemoteRunStore.self) var run
  @Environment(PushRegistrationController.self) private var push
  @State private var technicalExpanded = false
  @State private var cameraFailure: CameraScanFailure?

  var body: some View {
    VStack(spacing: 0) {
      RemoteHeader(title: ConnectionCopy.connectMac, backAction: model.canGoBack ? { model.goBack() } : nil) {
        Color.clear.frame(width: 44, height: 44)
      }
      ScrollView {
        VStack(spacing: 0) {
          pairMark.padding(.top, 34).padding(.bottom, 25)
          Text(ConnectionCopy.pairHeading)
            .font(.system(size: 25, weight: .bold)).tracking(-0.6).multilineTextAlignment(.center)
          Text(ConnectionCopy.pairLead)
            .font(.system(size: 14)).foregroundStyle(Palette.dim).multilineTextAlignment(.center)
            .padding(.top, 9).padding(.horizontal, 22)

          VStack(spacing: 0) {
            step(1, ConnectionCopy.pairStepScan)
            step(2, ConnectionCopy.pairStepVerify)
            step(3, ConnectionCopy.pairStepApprove)
          }
          .padding(.top, 26)

          pairingStatus.padding(.top, 18)

          if !push.pendingRevocations.isEmpty {
            PushPendingRevocationNotice(entries: push.pendingRevocations.entries) { identity in
              push.acknowledgeManualMacRevoke(identity: identity)
            }
            .padding(.top, 18)
          }

          HStack(alignment: .top, spacing: 9) {
            Image(systemName: Symbol.shield).font(.system(size: 16)).foregroundStyle(Palette.ok)
            Text(ConnectionCopy.pairTrust)
              .font(.system(size: 11)).foregroundStyle(Palette.dim).frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(13).background(Palette.panel2, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
          .padding(.top, 18)
        }
        .padding(.horizontal, 24).padding(.bottom, 20)
      }
      .scrollIndicators(.hidden)

      VStack(spacing: 8) {
        Button { cameraFailure = nil; model.pairing = .scanning } label: {
          Label(ConnectionCopy.scanPairingCode, systemImage: "qrcode.viewfinder")
            .font(.system(size: 15, weight: .semibold)).frame(maxWidth: .infinity, minHeight: 48)
            .foregroundStyle(Palette.onAccent).background(Palette.accentFill, in: Capsule())
        }
        .buttonStyle(.plain)
      }
      .padding(.horizontal, 20).padding(.bottom, 18)
    }
    .background(Palette.main)
    .fullScreenCover(isPresented: scanning) {
      if let cameraFailure {
        EmptyState(title: ConnectionCopy.cameraAccessTitle, detail: cameraFailure.detail, symbol: "camera",
                   action: .init(label: ConnectionCopy.back, perform: { model.pairing = .idle }))
          .frame(maxHeight: .infinity)
          .background(Palette.main)
      } else {
        ZStack(alignment: .topTrailing) {
          QRScanner(onCode: { code in model.pairing = .idle; model.beginPair(scanned: code, runStore: run) },
                    onFailure: { failure in cameraFailure = failure }).ignoresSafeArea()
          Button(ConnectionCopy.cancel) { model.pairing = .idle }
            .font(.system(size: 15, weight: .semibold)).foregroundStyle(.white).padding(16)
        }
      }
    }
    .onChange(of: model.pairing) { technicalExpanded = false }
  }

  private var pairMark: some View {
    ZStack(alignment: .bottomTrailing) {
      Image(systemName: Symbol.laptop).font(.system(size: 35, weight: .light)).foregroundStyle(Palette.fg)
        .frame(width: 88, height: 88).background(Palette.panel2, in: RoundedRectangle(cornerRadius: 27, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 27, style: .continuous).stroke(Palette.border))
        .shadow(color: .black.opacity(0.07), radius: 18, y: 10)
      Image(systemName: "iphone").font(.system(size: 20, weight: .medium)).foregroundStyle(Palette.onAccent)
        .frame(width: 40, height: 40).background(Palette.accentFill, in: Circle()).offset(x: 8, y: 8)
    }
  }

  private var scanning: Binding<Bool> {
    Binding(get: { model.pairing == .scanning }, set: { if !$0 && model.pairing == .scanning { model.pairing = .idle } })
  }

  @ViewBuilder private var pairingStatus: some View {
    switch model.pairing {
    case .idle, .scanning:
      EmptyView()
    case .proving:
      statusCard(ConnectionCopy.pairingProving, tint: Palette.accent, progress: true)
    case let .awaitingConfirmation(fingerprint):
      statusCard(ConnectionCopy.pairingAwaiting(fingerprint), tint: Palette.warn)
    case let .paired(deviceId):
      statusCard(ConnectionCopy.pairingPaired(deviceId), tint: Palette.ok)
    case let .failed(failure):
      failureCard(failure)
    }
  }

  private func statusCard(_ text: String, tint: Color, progress: Bool = false) -> some View {
    HStack(alignment: .top, spacing: 10) {
      if progress { ProgressView().controlSize(.small) }
      else { Circle().fill(tint).frame(width: 8, height: 8).padding(.top, 5) }
      Text(text).font(.system(size: 13)).frame(maxWidth: .infinity, alignment: .leading)
    }
    .foregroundStyle(Palette.fg).padding(13)
    .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
  }

  private func failureCard(_ failure: PairingFailure) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      EmptyState(title: failure.message, symbol: nil, size: .row)
      if let detail = failure.technicalDetail {
        DisclosureGroup(ConnectionCopy.technicalDetails, isExpanded: $technicalExpanded) {
          Text(detail).font(.system(size: 11, design: .monospaced)).foregroundStyle(Palette.dim)
            .textSelection(.enabled).padding(.top, 6)
        }
        .font(.system(size: 13))
      }
    }
    .foregroundStyle(Palette.fg).padding(13)
    .background(Palette.bad.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    .accessibilityIdentifier("pairing-failure")
  }

  private func step(_ number: Int, _ text: String) -> some View {
    HStack(spacing: 12) {
      Text("\(number)").font(.system(size: 11, weight: .bold)).foregroundStyle(Palette.fg)
        .padding(7).frame(minWidth: 27, minHeight: 27).background(Palette.panel2, in: Circle())
      Text(text).font(.system(size: 14.5)).foregroundStyle(Palette.fg)
      Spacer()
    }
    .frame(minHeight: 48)
  }
}

// Visible on the unpaired screen and while re-pairing: a local unpair whose
// push revocation was not confirmed must not disappear into a silent success.
struct PushPendingRevocationNotice: View {
  let entries: [G0Transport.FleetPushPendingRevocation]
  let onAcknowledgeManual: (G0Transport.FleetPushRevocationIdentity) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 9) {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.system(size: 14)).foregroundStyle(Palette.warn)
        Text(ConnectionCopy.pushPendingRevocationTitle)
          .font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
      }
      ForEach(entries, id: \.identity) { entry in
        VStack(alignment: .leading, spacing: 6) {
          Text(entry.phase == .manualMacRevoke
               ? ConnectionCopy.pushPendingManual(host: entry.host, deviceId: entry.identity.deviceId)
               : ConnectionCopy.pushPendingRetry(host: entry.host, deviceId: entry.identity.deviceId))
            .font(.system(size: 12)).foregroundStyle(Palette.dim)
            .fixedSize(horizontal: false, vertical: true)
          if entry.phase == .manualMacRevoke {
            Button { onAcknowledgeManual(entry.identity) } label: {
              Text(ConnectionCopy.pushPendingManualAcknowledge)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Palette.accentText)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("push-pending-manual-ack")
          }
        }
      }
    }
    .padding(13).frame(maxWidth: .infinity, alignment: .leading)
    .background(Palette.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    .accessibilityIdentifier("push-pending-revocation")
  }
}
