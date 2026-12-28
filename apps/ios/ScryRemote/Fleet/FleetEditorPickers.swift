import SwiftUI

// Pickers the editor opens as sheets: timezone names, host-reported models and
// machines to map a workspace path to. Each reads its choices from the host or
// the system timezone database; nothing is invented.

struct FleetTimezonePickerView: View {
  @Binding var selection: String
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""

  private static let common = [
    "UTC", "Asia/Shanghai", "Asia/Tokyo", "Asia/Singapore",
    "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles",
  ]
  private static let all = TimeZone.knownTimeZoneIdentifiers.sorted()

  private var rows: [String] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let source: [String]
    if trimmed.isEmpty {
      source = [TimeZone.current.identifier] + Self.common + Self.all
    } else {
      source = Self.all.filter { $0.localizedCaseInsensitiveContains(trimmed) }
    }
    var seen = Set<String>()
    return source.filter { seen.insert($0).inserted }
  }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: FleetCopy.chooseTimezone, subtitle: selection)
      HStack(spacing: 8) {
        Image(systemName: Symbol.search).font(Typography.reply).foregroundStyle(Palette.dim)
        TextField(FleetCopy.timezoneSearch, text: $query)
          .font(Typography.reply)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
          .accessibilityIdentifier("fleet-timezone-search")
        if !query.isEmpty {
          Button { query = "" } label: {
            Image(systemName: "xmark.circle.fill").font(Typography.reply).foregroundStyle(Palette.dim2)
              .frame(width: 44, height: 44)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(ConnectionCopy.clearSearch)
        }
      }
      .padding(.leading, 12).frame(minHeight: 40)
      .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3, lineWidth: 1))
      .padding(.horizontal, 16).padding(.bottom, 8)
      ScrollView {
        LazyVStack(spacing: 0) {
          if rows.isEmpty {
            Text(FleetCopy.timezoneNoMatch).font(Typography.meta).foregroundStyle(Palette.dim2)
              .padding(.vertical, 24)
          }
          ForEach(rows, id: \.self) { identifier in
            Button {
              selection = identifier
              dismiss()
            } label: {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  Text(identifier).font(Typography.reply).foregroundStyle(Palette.fg)
                  if identifier == TimeZone.current.identifier {
                    Text(FleetCopy.timezoneCurrentHint).font(Typography.meta).foregroundStyle(Palette.dim2)
                  }
                }
                Spacer(minLength: 0)
                if identifier == selection {
                  Image(systemName: Symbol.check).font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Palette.accent)
                }
              }
              .padding(.horizontal, 16).frame(minHeight: 48).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(identifier == selection ? .isSelected : [])
            Divider().overlay(Palette.border3).padding(.leading, 16)
          }
        }
        .padding(.bottom, 20)
      }
      .scrollDismissesKeyboard(.interactively)
    }
    .background(Palette.main)
  }
}

struct FleetModelPickerView: View {
  let onSelect: (FleetModelChoice) -> Void
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store
  @State private var machineId: String?

  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var defaultMachineID: String? {
    machines.first(where: { $0.availability == .available })?.id ?? machines.first?.id
  }
  private var selectedMachineID: String? {
    if let machineId, machines.contains(where: { $0.id == machineId }) { return machineId }
    return defaultMachineID
  }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: FleetCopy.modelPickerTitle, subtitle: FleetCopy.chooseModelFromHost)
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          machinesArea
          if let id = selectedMachineID {
            providersArea(id)
          }
          Text(FleetCopy.modelPickerEmptyModels).font(.system(size: 11)).foregroundStyle(Palette.dim2)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 6).padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
    }
    .background(Palette.main)
    .task(id: selectedMachineID) {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      if store.machines.value == nil { await store.loadMachines() }
      guard let id = selectedMachineID else { return }
      await store.loadProviders(machineId: id)
    }
  }

  @ViewBuilder private var machinesArea: some View {
    switch store.machines {
    case .idle, .loading:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        Text(FleetCopy.readingMachines).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
      .padding(.horizontal, 16)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadMachines() }
      }
      .padding(.horizontal, 16)
    case let .loaded(list):
      if list.isEmpty {
        Text("\(FleetCopy.noMachines)。\(FleetCopy.noMachinesDetail)")
          .font(Typography.meta).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 16)
      } else {
        Picker(FleetCopy.modelPickerMachine,
               selection: Binding(get: { selectedMachineID ?? "" }, set: { machineId = $0 })) {
          ForEach(list) { machine in
            Text("\(machine.name) · \(FleetPresentation.machineAvailability(machine.availability))")
              .tag(machine.id)
          }
        }
        .pickerStyle(.menu)
        .tint(Palette.accentText)
        .padding(.horizontal, 16)
        .accessibilityIdentifier("fleet-model-machine")
      }
    }
  }

  @ViewBuilder private func providersArea(_ machineId: String) -> some View {
    let state = store.providers[machineId] ?? .idle
    let refreshFailure = store.providersRefreshFailure[machineId]
    switch state {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingProviders, count: 3, rowHeight: 44, icon: false)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadProviders(machineId: machineId) }
      }
      .padding(.horizontal, 16)
    case let .loaded(envelope):
      VStack(alignment: .leading, spacing: 12) {
        if let refreshFailure {
          FleetRefreshFailureBanner(failure: refreshFailure) {
            Task { await store.loadProviders(machineId: machineId, refresh: true) }
          }
        }
        if envelope.providers.isEmpty {
          Text("\(FleetCopy.noProviders)。\(FleetCopy.noProvidersDetail)")
            .font(Typography.meta).foregroundStyle(Palette.dim2)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16)
        } else {
          VStack(alignment: .leading, spacing: 10) {
            ForEach(envelope.providers, id: \.providerId) { provider in
              FleetCard {
                HStack(spacing: 8) {
                  Text(FleetPresentation.providerLabel(provider.providerId))
                    .font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.provider(provider.providerId))
                  Spacer(minLength: 0)
                  FleetStatusPill(text: FleetPresentation.providerAvailability(provider.availability),
                                  tint: providerTint(provider.availability))
                }
                if let models = provider.models, !models.isEmpty {
                  VStack(spacing: 0) {
                    ForEach(models, id: \.self) { model in
                      Button {
                        onSelect(FleetModelChoice(provider: provider.providerId, model: model, effort: nil))
                      } label: {
                        HStack(spacing: 8) {
                          Text(model).font(Typography.reply).foregroundStyle(Palette.fg)
                            .lineLimit(2).multilineTextAlignment(.leading)
                          Spacer(minLength: 0)
                          Text(FleetCopy.modelPickerUse).font(Typography.meta.weight(.semibold))
                            .foregroundStyle(Palette.accentText)
                        }
                        .frame(minHeight: 44).contentShape(Rectangle())
                      }
                      .buttonStyle(.plain)
                      .accessibilityIdentifier("fleet-pick-model-\(provider.providerId)-\(model)")
                    }
                  }
                } else {
                  Text(FleetCopy.modelPickerEmptyModels).font(Typography.meta).foregroundStyle(Palette.dim2)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
              .padding(.horizontal, 16)
            }
          }
        }
      }
    }
  }

  private func providerTint(_ availability: FleetMachineProviderAvailability) -> Color {
    switch availability {
    case .ready: return Palette.ok
    case .authRequired: return Palette.warn
    case .unavailable: return Palette.bad
    case .unknown: return Palette.dim2
    }
  }
}

struct FleetMachinePickerView: View {
  let existing: Set<String>
  let onPick: (String) -> Void
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store

  private var scope: ExecutionTargetScope { targets.selectedScope }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var available: [FleetMachineSummary] { machines.filter { !existing.contains($0.id) } }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: FleetCopy.chooseMachine, subtitle: FleetCopy.addPath)
      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          content
        }
        .padding(.top, 6).padding(.bottom, 24)
      }
      .scrollIndicators(.hidden)
    }
    .background(Palette.main)
    .task {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      if store.machines.value == nil { await store.loadMachines() }
    }
  }

  @ViewBuilder private var content: some View {
    switch store.machines {
    case .idle, .loading:
      PlaceholderRows(label: FleetCopy.readingMachines, count: 4, rowHeight: 48, detail: true)
    case let .failed(failure), let .unsupported(failure):
      FleetFailureEmpty(failure: failure, busy: false) {
        Task { await store.loadMachines() }
      }
      .padding(.horizontal, 16)
    case let .loaded(list):
      if list.isEmpty {
        Text("\(FleetCopy.noMachines)。\(FleetCopy.noMachinesDetail)")
          .font(Typography.meta).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 16)
      } else if available.isEmpty {
        Text(FleetCopy.allMachinesAdded).font(Typography.meta).foregroundStyle(Palette.dim2)
          .padding(.horizontal, 16)
      } else {
        ForEach(available) { machine in
          Button { onPick(machine.id) } label: {
            HStack(spacing: 10) {
              Image(systemName: Symbol.laptop).font(.system(size: 16)).foregroundStyle(Palette.dim)
              VStack(alignment: .leading, spacing: 2) {
                Text(machine.name).font(Typography.reply).foregroundStyle(Palette.fg)
                Text("\(machine.id) · \(FleetPresentation.machineAvailability(machine.availability))")
                  .font(Typography.meta).foregroundStyle(Palette.dim2)
              }
              Spacer(minLength: 0)
              Image(systemName: Symbol.chevron).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.dim2)
            }
            .padding(.horizontal, 16).frame(minHeight: 52).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("fleet-pick-machine-\(machine.id)")
          Divider().overlay(Palette.border3).padding(.leading, 16)
        }
      }
    }
  }
}
