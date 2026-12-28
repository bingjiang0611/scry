import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// Create or edit one schedule. The form mirrors the shared contract's limits
// and trigger kinds; the host still validates every field. Submitting is a
// single write: an unconfirmed outcome keeps the sheet open with a retry that
// reuses the same request id.
struct FleetEditorView: View {
  let schedule: FleetSchedule?
  @EnvironmentObject private var model: AppModel
  @Environment(ExecutionTargetCoordinator.self) private var targets
  @Environment(FleetStore.self) private var store
  @Environment(\.dismiss) private var dismiss

  @State private var editor: FleetEditorState
  @State private var editorID = UUID()
  @State private var showIssues = false
  @State private var saving = false
  @State private var showTimezonePicker = false
  @State private var showModelPicker = false
  @State private var showMachinePicker = false
  @State private var modelPickTarget: ModelPickTarget = .preferred

  enum ModelPickTarget: Equatable {
    case preferred
    case fallback(Int)
  }

  private struct MachineRow: Identifiable {
    let id: String
    let title: String
    let detail: String
    // 1-based preference rank for selected machines in `.prefer` mode.
    let priority: Int?
  }

  init(schedule: FleetSchedule?) {
    self.schedule = schedule
    _editor = State(initialValue: schedule.map(FleetEditorState.init(schedule:)) ?? FleetEditorState())
  }

  private var issues: [FleetEditorIssue] { editor.issues() }
  private var machines: [FleetMachineSummary] { store.machines.value ?? [] }
  private var formDisabled: Bool { saving || store.isWriteBlocked }
  private var isEditing: Bool { schedule != nil }
  private var scope: ExecutionTargetScope { targets.selectedScope }

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: isEditing ? FleetCopy.editSchedule : FleetCopy.newSchedule,
                  subtitle: schedule?.name ?? FleetCopy.schedulesTitle)
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          FleetNoticeBanner(store: store, onRetrySuccess: { dismiss() })
          Group {
            if showIssues && !issues.isEmpty { issueCard }
            basicsSection
            triggerSection
            workspaceSection
            placementSection
            modelsSection
            notificationSection
            dependencySection
            Text(FleetCopy.editorFooter).font(.system(size: 11)).foregroundStyle(Palette.dim2)
              .padding(.horizontal, 16)
          }
          .disabled(formDisabled)
        }
        .padding(.bottom, 20)
      }
      .scrollIndicators(.hidden)
      .scrollDismissesKeyboard(.interactively)
      saveBar
    }
    .background(Palette.main)
    .task {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      store.dismissNotice()
      if store.machines.value == nil { await store.loadMachines() }
      await store.loadDependencyCandidates()
    }
    .sheet(isPresented: $showTimezonePicker) {
      FleetTimezonePickerView(selection: $editor.timezone)
        .presentationDetents([.large])
    }
    .sheet(isPresented: $showModelPicker) {
      FleetModelPickerView { choice in
        applyModel(choice)
        showModelPicker = false
      }
      .presentationDetents([.large])
    }
    .sheet(isPresented: $showMachinePicker) {
      FleetMachinePickerView(existing: Set(editor.paths.keys)) { machineId in
        if editor.paths[machineId] == nil { editor.paths[machineId] = "" }
        showMachinePicker = false
      }
      .presentationDetents([.large])
    }
  }

  // MARK: - Save

  private var saveBar: some View {
    HStack(spacing: 10) {
      Button { dismiss() } label: {
        Text(FleetCopy.cancel).font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
          .frame(maxWidth: .infinity, minHeight: 46)
          .background(Palette.panel2, in: Capsule())
          .overlay(Capsule().strokeBorder(Palette.border, lineWidth: 1))
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("fleet-editor-cancel")
      Button { save() } label: {
        HStack(spacing: 6) {
          if saving || store.writeInFlight != nil { ProgressView().controlSize(.mini) }
          Text(isEditing ? FleetCopy.save : FleetCopy.create)
            .font(Typography.rowTitle.weight(.semibold))
        }
        .foregroundStyle(Palette.onAccent)
        .frame(maxWidth: .infinity, minHeight: 46)
        .background(Palette.accentFill, in: Capsule())
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(formDisabled)
      .opacity(formDisabled ? 0.5 : 1)
      .accessibilityIdentifier("fleet-editor-save")
    }
    .padding(.horizontal, 16).padding(.vertical, 10)
    .background(Palette.main)
    .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1) }
  }

  private func save() {
    showIssues = true
    guard case let .success(draft) = editor.validatedDraft() else { return }
    saving = true
    Task {
      store.activate(scopeID: scope.id, client: targets.selectedStore.makeClient())
      let outcome: FleetStore.WriteOutcome
      if let schedule {
        outcome = await store.saveSchedule(schedule, draft: draft)
      } else {
        outcome = await store.createSchedule(draft)
      }
      saving = false
      if outcome == .succeeded { dismiss() }
    }
  }

  private func applyModel(_ choice: FleetModelChoice) {
    switch modelPickTarget {
    case .preferred:
      editor.preferredProvider = choice.provider
      editor.preferredModel = choice.model
      editor.preferredEffort = choice.effort ?? ""
    case let .fallback(index):
      guard editor.fallbacks.indices.contains(index) else { return }
      editor.fallbacks[index].provider = choice.provider
      editor.fallbacks[index].model = choice.model
      editor.fallbacks[index].effort = choice.effort ?? ""
    }
  }

  // MARK: - Shared field styling

  private func section<Content: View>(_ title: String, @ViewBuilder content: @escaping () -> Content) -> some View {
    FleetCard {
      Text(title).font(Typography.groupLabel).foregroundStyle(Palette.dim)
      content()
    }
    .padding(.horizontal, 16)
  }

  private func labeled<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(label).font(Typography.meta).foregroundStyle(Palette.dim2)
      content()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func textField(_ placeholder: String, text: Binding<String>, identifier: String,
                         capitalization: TextInputAutocapitalization = .never,
                         autocorrect: Bool = false,
                         keyboard: UIKeyboardType = .default) -> some View {
    TextField(placeholder, text: text)
      .font(Typography.reply)
      .foregroundStyle(Palette.fg)
      .textInputAutocapitalization(capitalization)
      .autocorrectionDisabled(!autocorrect)
      .keyboardType(keyboard)
      .padding(.horizontal, 10).frame(minHeight: 42)
      .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3, lineWidth: 1))
      .accessibilityIdentifier(identifier)
  }

  private var issueCard: some View {
    FleetCard {
      HStack(spacing: 6) {
        Image(systemName: "exclamationmark.triangle").foregroundStyle(Palette.warnText)
        Text(FleetCopy.issueTitle).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.fg)
      }
      ForEach(Array(issues.enumerated()), id: \.offset) { _, issue in
        Text("· \(issue.message)").font(Typography.meta).foregroundStyle(Palette.dim)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.horizontal, 16)
    .accessibilityIdentifier("fleet-editor-issues")
  }

  // MARK: - Basics

  private var basicsSection: some View {
    section(FleetCopy.basicsSection) {
      labeled(FleetCopy.scheduleName) {
        textField("名称", text: $editor.name, identifier: "fleet-name",
                  capitalization: .sentences, autocorrect: true)
      }
      labeled(FleetCopy.prompt) {
        ZStack(alignment: .topLeading) {
          if editor.prompt.isEmpty {
            Text(FleetCopy.promptPlaceholder).font(Typography.reply).foregroundStyle(Palette.dim2)
              .padding(.horizontal, 14).padding(.vertical, 12).allowsHitTesting(false)
          }
          TextEditor(text: $editor.prompt)
            .font(Typography.reply)
            .foregroundStyle(Palette.fg)
            .scrollContentBackground(.hidden)
            .frame(minHeight: 120)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .accessibilityIdentifier("fleet-prompt")
            .accessibilityLabel(FleetCopy.prompt)
        }
        .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3, lineWidth: 1))
      }
      Text(FleetCopy.promptBytes(editor.prompt.utf8.count, FleetLimits.maxPromptBytes))
        .font(Typography.meta)
        .foregroundStyle(editor.prompt.utf8.count > FleetLimits.maxPromptBytes ? Palette.bad : Palette.dim2)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
  }

  // MARK: - Trigger

  private var timeBinding: Binding<Date> {
    Binding(get: {
      Calendar.current.date(bySettingHour: editor.hour, minute: editor.minute, second: 0, of: Date()) ?? Date()
    }, set: { date in
      let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
      editor.hour = parts.hour ?? 0
      editor.minute = parts.minute ?? 0
    })
  }

  private var triggerSection: some View {
    section(FleetCopy.triggerSection) {
      Picker(FleetCopy.triggerPickerLabel, selection: $editor.triggerKind) {
        ForEach(FleetTriggerKind.allCases) { kind in
          Text(kind.title).tag(kind)
        }
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      .accessibilityIdentifier("fleet-trigger-kind")
      triggerFields
      if editor.triggerKind != .once && editor.triggerKind != .interval {
        timezoneRow
      }
      if let preview = editor.triggerDescription {
        VStack(alignment: .leading, spacing: 2) {
          Text(FleetCopy.cronPreviewLabel).font(Typography.meta).foregroundStyle(Palette.dim2)
          Text(preview).font(Typography.meta).foregroundStyle(Palette.dim)
        }
      }
    }
  }

  @ViewBuilder private var triggerFields: some View {
    switch editor.triggerKind {
    case .once:
      DatePicker(FleetCopy.onceLabel, selection: $editor.onceAt,
                 displayedComponents: [.date, .hourAndMinute])
        .font(Typography.reply)
        .accessibilityIdentifier("fleet-once-at")
    case .interval:
      labeled(FleetCopy.intervalLabel) {
        HStack(spacing: 8) {
          TextField("30", value: $editor.intervalCount, format: .number)
            .font(Typography.reply).foregroundStyle(Palette.fg)
            .keyboardType(.numberPad)
            .padding(.horizontal, 10).frame(width: 96).frame(minHeight: 42)
            .background(Palette.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.border3, lineWidth: 1))
            .accessibilityIdentifier("fleet-interval-count")
          Picker(FleetCopy.intervalLabel, selection: $editor.intervalUnit) {
            ForEach(FleetIntervalUnit.allCases) { unit in
              Text(unit.title).tag(unit)
            }
          }
          .pickerStyle(.menu)
          .tint(Palette.accentText)
          Spacer(minLength: 0)
        }
      }
      DatePicker(FleetCopy.intervalAnchorLabel, selection: $editor.intervalAnchor,
                 displayedComponents: [.date, .hourAndMinute])
        .font(Typography.reply)
        .accessibilityIdentifier("fleet-interval-anchor")
    case .daily:
      DatePicker(FleetCopy.timeLabel, selection: timeBinding, displayedComponents: .hourAndMinute)
        .font(Typography.reply)
        .accessibilityIdentifier("fleet-daily-time")
    case .weekly:
      Picker(FleetCopy.weekdayLabel, selection: $editor.weeklyWeekday) {
        ForEach(1...7, id: \.self) { weekday in
          Text(weekdayName(weekday)).tag(weekday)
        }
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      DatePicker(FleetCopy.timeLabel, selection: timeBinding, displayedComponents: .hourAndMinute)
        .font(Typography.reply)
        .accessibilityIdentifier("fleet-weekly-time")
    case .monthly:
      Picker(FleetCopy.monthlyDayLabel, selection: $editor.monthlyDay) {
        ForEach(1...31, id: \.self) { day in
          Text(FleetCopy.monthlyDayOption(day)).tag(day)
        }
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      DatePicker(FleetCopy.timeLabel, selection: timeBinding, displayedComponents: .hourAndMinute)
        .font(Typography.reply)
        .accessibilityIdentifier("fleet-monthly-time")
    case .cron:
      labeled(FleetCopy.cronLabel) {
        textField("0 9 * * *", text: $editor.cronExpression, identifier: "fleet-cron",
                  keyboard: .asciiCapable)
          .font(Typography.mono)
      }
      Text(FleetCopy.cronHint).font(Typography.meta).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var timezoneRow: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button { showTimezonePicker = true } label: {
        HStack(spacing: 8) {
          Text(FleetCopy.timezone).font(Typography.meta).foregroundStyle(Palette.dim2)
          Spacer(minLength: 0)
          Text(editor.timezone).font(Typography.reply).foregroundStyle(Palette.fg).lineLimit(1)
          Image(systemName: Symbol.chevron).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.dim2)
        }
        .frame(minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("fleet-timezone")
      if let issue = FleetEditorState.timezoneIssue(editor.timezone) {
        Text(issue).font(Typography.meta).foregroundStyle(Palette.bad)
      }
    }
  }

  private func weekdayName(_ weekday: Int) -> String {
    let symbols = Calendar.current.weekdaySymbols
    guard !symbols.isEmpty else { return "\(weekday)" }
    return symbols[(weekday - 1) % symbols.count]
  }

  // MARK: - Workspace

  private var workspaceSection: some View {
    section(FleetCopy.workspaceSection) {
      Picker(FleetCopy.workspaceTypeLabel, selection: $editor.workspaceKind) {
        ForEach(FleetWorkspaceKind.allCases) { kind in
          Text(kind.title).tag(kind)
        }
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("fleet-workspace-kind")
      if editor.workspaceKind == .gitRepo {
        labeled(FleetCopy.repository) {
          textField(FleetCopy.repositoryHint, text: $editor.repository, identifier: "fleet-repository",
                    keyboard: .URL)
        }
      }
      labeled(FleetCopy.branch) {
        textField(FleetCopy.branchPlaceholder, text: $editor.branch, identifier: "fleet-branch")
      }
      pathsEditor
    }
  }

  private var pathsEditor: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(editor.workspaceKind == .gitRepo ? FleetCopy.pathsOptionalTitle : FleetCopy.pathsRequiredTitle)
        .font(Typography.meta).foregroundStyle(Palette.dim2)
      ForEach(editor.paths.keys.sorted(), id: \.self) { machineId in
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) {
            Text(FleetPresentation.machineName(machineId, machines: machines))
              .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.fg)
            Spacer(minLength: 0)
            Button {
              editor.paths.removeValue(forKey: machineId)
            } label: {
              Image(systemName: "trash").font(.system(size: 13)).foregroundStyle(Palette.dim)
                .frame(width: 36, height: 36).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(FleetCopy.removePath)
          }
          textField(FleetCopy.pathPlaceholder, text: pathBinding(machineId),
                    identifier: "fleet-path-\(machineId)")
        }
        .padding(8)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      Button { showMachinePicker = true } label: {
        HStack(spacing: 5) {
          Image(systemName: Symbol.plus).font(.system(size: 12, weight: .semibold))
          Text(FleetCopy.addPath).font(Typography.meta.weight(.semibold))
        }
        .foregroundStyle(Palette.accentText)
        .frame(minHeight: 40).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("fleet-add-path")
      machinesHint
    }
  }

  private func pathBinding(_ machineId: String) -> Binding<String> {
    Binding(get: { editor.paths[machineId] ?? "" }, set: { editor.paths[machineId] = $0 })
  }

  @ViewBuilder private var machinesHint: some View {
    switch store.machines {
    case .idle, .loading:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        Text(FleetCopy.readingMachines).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
    case let .failed(failure), let .unsupported(failure):
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(failure.message).font(Typography.meta).foregroundStyle(Palette.warnText)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        Button(FleetCopy.retry) { Task { await store.loadMachines() } }
          .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(minHeight: 32).buttonStyle(.plain)
      }
    case let .loaded(list):
      if list.isEmpty {
        Text("\(FleetCopy.noMachines)。\(FleetCopy.noMachinesDetail)")
          .font(Typography.meta).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  // MARK: - Placement

  private var placementSection: some View {
    section(FleetCopy.placementSection) {
      Picker(FleetCopy.placementModeLabel, selection: $editor.placementMode) {
        ForEach(FleetPlacementMode.allCases) { mode in
          Text(mode.title).tag(mode)
        }
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("fleet-placement-mode")
      Text(placementFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
      if editor.placementMode != .auto {
        if editor.machineIds.isEmpty {
          Text(FleetCopy.chooseMachinesHint).font(Typography.meta).foregroundStyle(Palette.warnText)
        }
        machineSelection
      }
      Divider().overlay(Palette.border)
      Toggle(FleetCopy.strictLabel, isOn: $editor.strict)
        .font(Typography.reply)
        .tint(Palette.accentFill)
        .accessibilityIdentifier("fleet-strict")
      Text(FleetCopy.strictFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
      Divider().overlay(Palette.border)
      Picker(FleetCopy.overlapLabel, selection: $editor.overlap) {
        Text(FleetPresentation.overlap(.skip)).tag(FleetOverlapPolicy.skip)
        Text(FleetPresentation.overlap(.queueOnce)).tag(FleetOverlapPolicy.queueOnce)
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      .accessibilityIdentifier("fleet-overlap")
      Text(FleetCopy.overlapFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
      Divider().overlay(Palette.border)
      probeArea
    }
  }

  private var placementFooter: String {
    switch editor.placementMode {
    case .auto: return FleetCopy.placementAutoFooter
    case .prefer: return FleetCopy.placementPreferFooter
    case .fixed: return FleetCopy.placementFixedFooter
    }
  }

  @ViewBuilder private var machineSelection: some View {
    switch store.machines {
    case .idle, .loading:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        Text(FleetCopy.readingMachines).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
    case let .failed(failure), let .unsupported(failure):
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(failure.message).font(Typography.meta).foregroundStyle(Palette.warnText)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        Button(FleetCopy.retry) { Task { await store.loadMachines() } }
          .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(minHeight: 36).buttonStyle(.plain)
      }
    case let .loaded(list):
      if list.isEmpty {
        Text("\(FleetCopy.noMachines)。\(FleetCopy.noMachinesDetail)")
          .font(Typography.meta).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        VStack(spacing: 0) {
          ForEach(machineRows(list)) { row in
            machineToggle(row)
          }
        }
      }
    }
  }

  // `.prefer` must show the exact order sent to the host: selected machines
  // first with their priority rank, then the remaining host machines. `.fixed`
  // and `.auto` keep the host list order because they do not rank machines.
  private func machineRows(_ list: [FleetMachineSummary]) -> [MachineRow] {
    let byID = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    if editor.placementMode == .prefer {
      let selectedIDs = Set(editor.machineIds)
      let selected = editor.machineIds.enumerated().map { index, id in
        machineRow(id: id, machine: byID[id], priority: index + 1)
      }
      let remaining = list.filter { !selectedIDs.contains($0.id) }.map {
        machineRow(id: $0.id, machine: $0, priority: nil)
      }
      return selected + remaining
    }
    let knownIDs = Set(list.map(\.id))
    let listRows = list.map { machineRow(id: $0.id, machine: $0, priority: nil) }
    let unknownRows = editor.machineIds.filter { !knownIDs.contains($0) }.sorted().map {
      machineRow(id: $0, machine: nil, priority: nil)
    }
    return listRows + unknownRows
  }

  private func machineRow(id: String, machine: FleetMachineSummary?, priority: Int?) -> MachineRow {
    MachineRow(
      id: id,
      title: machine?.name ?? FleetPresentation.machineName(id, machines: machines),
      detail: machine.map { "\($0.id) · \(FleetPresentation.machineAvailability($0.availability))" }
        ?? FleetCopy.notRecorded,
      priority: priority
    )
  }

  private func machineToggle(_ row: MachineRow) -> some View {
    let selected = editor.machineIds.contains(row.id)
    return Button {
      editor.toggleMachine(row.id)
    } label: {
      HStack(spacing: 8) {
        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
          .font(.system(size: 18)).foregroundStyle(selected ? Palette.accent : Palette.dim2)
        if let priority = row.priority {
          Text("\(priority)")
            .font(Typography.meta.weight(.semibold))
            .foregroundStyle(Palette.accentText)
            .frame(minWidth: 22, minHeight: 22)
            .background(Palette.accentSoft, in: Circle())
            .accessibilityLabel("\(priority)")
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(row.title).font(Typography.reply).foregroundStyle(Palette.fg)
          Text(row.detail).font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(2)
        }
        Spacer(minLength: 0)
      }
      .frame(minHeight: 48).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityIdentifier("fleet-machine-\(row.id)")
  }

  @ViewBuilder private var probeArea: some View {
    let key = (try? editor.validatedDraft().get()).map { FleetStore.PlacementCheck(editorID: editorID, draft: $0) }
    let result = store.placementResult(for: key)
    VStack(alignment: .leading, spacing: 6) {
      Button {
        showIssues = true
        if let key { Task { await store.probePlacement(key) } }
      } label: {
        HStack(spacing: 5) {
          if result.isLoading {
            ProgressView().controlSize(.mini)
          } else {
            Image(systemName: "scope").font(.system(size: 12, weight: .semibold))
          }
          Text(result.isLoading ? FleetCopy.probingPlacement : FleetCopy.probePlacement)
            .font(Typography.meta.weight(.semibold))
        }
        .foregroundStyle(Palette.accentText)
        .frame(minHeight: 40).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(result.isLoading)
      .accessibilityIdentifier("fleet-probe-placement")
      probeResult(result)
    }
  }

  @ViewBuilder private func probeResult(_ state: FleetStore.LoadState<FleetMachineSelectionResult>) -> some View {
    switch state {
    case .idle, .loading:
      EmptyView()
    case let .failed(failure), let .unsupported(failure):
      Text(failure.message).font(Typography.meta).foregroundStyle(Palette.warnText)
        .fixedSize(horizontal: false, vertical: true)
    case let .loaded(result):
      VStack(alignment: .leading, spacing: 3) {
        if let selection = result.selection {
          Text("\(FleetCopy.probeSelected)：\(FleetPresentation.machineName(selection.machineId, machines: machines)) · \(FleetPresentation.machineReason(selection.reason))")
            .font(Typography.meta).foregroundStyle(Palette.fg).fixedSize(horizontal: false, vertical: true)
          if !selection.candidates.isEmpty {
            Text("\(FleetCopy.probeCandidates)：\(selection.candidates.map { FleetPresentation.machineName($0, machines: machines) }.joined(separator: "、"))")
              .font(Typography.meta).foregroundStyle(Palette.dim2).fixedSize(horizontal: false, vertical: true)
          }
        } else {
          Text(FleetCopy.probeNoSelection).font(Typography.meta).foregroundStyle(Palette.dim)
        }
        ForEach(Array(result.rejected.enumerated()), id: \.offset) { _, rejection in
          Text("\(FleetPresentation.machineName(rejection.machineId, machines: machines)) · \(FleetPresentation.machineRejection(rejection.reason))")
            .font(Typography.meta).foregroundStyle(Palette.dim2).fixedSize(horizontal: false, vertical: true)
        }
      }
      .accessibilityIdentifier("fleet-probe-result")
    }
  }

  // MARK: - Models

  private var modelsSection: some View {
    section(FleetCopy.modelsSection) {
      modelEditor(title: FleetCopy.preferredModelTitle,
                  provider: $editor.preferredProvider, model: $editor.preferredModel,
                  effort: $editor.preferredEffort, target: .preferred, onRemove: nil)
      Divider().overlay(Palette.border)
      Text(FleetCopy.fallbacksTitle).font(Typography.groupLabel).foregroundStyle(Palette.dim)
      if editor.fallbacks.isEmpty {
        Text(FleetCopy.fallbackEmpty).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
      ForEach(Array(editor.fallbacks.indices), id: \.self) { index in
        modelEditor(title: FleetCopy.fallbackLabel(index),
                    provider: fallbackBinding(index, \.provider),
                    model: fallbackBinding(index, \.model),
                    effort: fallbackBinding(index, \.effort),
                    target: .fallback(index),
                    onRemove: { editor.fallbacks.remove(at: index) })
      }
      Button {
        editor.fallbacks.append(FleetFallbackModel(provider: editor.preferredProvider, model: "", effort: ""))
      } label: {
        HStack(spacing: 5) {
          Image(systemName: Symbol.plus).font(.system(size: 12, weight: .semibold))
          Text(FleetCopy.addFallback).font(Typography.meta.weight(.semibold))
        }
        .foregroundStyle(Palette.accentText)
        .frame(minHeight: 40).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(editor.fallbacks.count >= FleetLimits.maxModelFallbacks)
      .opacity(editor.fallbacks.count >= FleetLimits.maxModelFallbacks ? 0.4 : 1)
      .accessibilityIdentifier("fleet-add-fallback")
    }
  }

  private func fallbackBinding(_ index: Int, _ keyPath: WritableKeyPath<FleetFallbackModel, String>) -> Binding<String> {
    Binding(get: {
      guard editor.fallbacks.indices.contains(index) else { return "" }
      return editor.fallbacks[index][keyPath: keyPath]
    }, set: { value in
      guard editor.fallbacks.indices.contains(index) else { return }
      editor.fallbacks[index][keyPath: keyPath] = value
    })
  }

  private func modelEditor(title: String, provider: Binding<String>, model: Binding<String>,
                           effort: Binding<String>, target: ModelPickTarget,
                           onRemove: (() -> Void)?) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text(title).font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.fg)
        Spacer(minLength: 0)
        if let onRemove {
          Button(action: onRemove) {
            Image(systemName: "trash").font(.system(size: 13)).foregroundStyle(Palette.dim)
              .frame(width: 36, height: 36).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(FleetCopy.removeFallback)
        }
      }
      Picker(FleetCopy.provider, selection: provider) {
        ForEach(FleetLimits.providerIds, id: \.self) { id in
          Text(FleetPresentation.providerLabel(id)).tag(id)
        }
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      .accessibilityIdentifier("fleet-model-provider")
      labeled(FleetCopy.modelId) {
        textField(FleetCopy.modelIdPlaceholder, text: model, identifier: "fleet-model-id")
      }
      labeled(FleetCopy.effortOptional) {
        textField(FleetCopy.effortPlaceholder, text: effort, identifier: "fleet-model-effort")
      }
      Button {
        modelPickTarget = target
        showModelPicker = true
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "list.bullet.rectangle").font(.system(size: 12, weight: .semibold))
          Text(FleetCopy.chooseModelFromHost).font(Typography.meta.weight(.semibold))
        }
        .foregroundStyle(Palette.accentText)
        .frame(minHeight: 40).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("fleet-choose-model")
    }
    .padding(10)
    .background(Palette.panel2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  // MARK: - Notification

  private var policyBinding: Binding<FleetNotificationPolicy> {
    Binding(get: { editor.notificationPolicy }, set: { value in
      editor.notificationPolicy = value
      if value == .never {
        editor.notificationChannels = []
      } else if editor.notificationChannels.isEmpty {
        editor.notificationChannels = [.center]
      }
    })
  }

  private var notificationSection: some View {
    section(FleetCopy.notificationSection) {
      Picker(FleetCopy.notificationPolicyLabel, selection: policyBinding) {
        ForEach(FleetNotificationPolicy.allCases, id: \.self) { policy in
          Text(FleetPresentation.notificationPolicy(policy)).tag(policy)
        }
      }
      .pickerStyle(.menu)
      .tint(Palette.accentText)
      .accessibilityIdentifier("fleet-notification-policy")
      if editor.notificationPolicy == .never {
        Text(FleetCopy.notificationNeverFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
      } else {
        Text(FleetCopy.notificationChannelsLabel).font(Typography.meta).foregroundStyle(Palette.dim2)
        VStack(spacing: 0) {
          ForEach(FleetNotificationChannel.allCases, id: \.self) { channel in
            let selected = editor.notificationChannels.contains(channel)
            Button {
              if selected { editor.notificationChannels.remove(channel) }
              else { editor.notificationChannels.insert(channel) }
            } label: {
              HStack(spacing: 8) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 18)).foregroundStyle(selected ? Palette.accent : Palette.dim2)
                Text(FleetPresentation.channelLabel(channel)).font(Typography.reply).foregroundStyle(Palette.fg)
                Spacer(minLength: 0)
              }
              .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("fleet-channel-\(channel.rawValue)")
          }
        }
        Text(FleetCopy.notificationChannelsFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  // MARK: - Dependencies

  private var dependencySection: some View {
    section(FleetCopy.dependencySection) {
      dependencyCandidates
      Text(FleetCopy.dependsOnFooter).font(Typography.meta).foregroundStyle(Palette.dim2)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder private var dependencyCandidates: some View {
    switch store.dependencyCandidates {
    case .idle, .loading:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        Text(FleetCopy.readingSchedules).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
    case let .failed(failure), let .unsupported(failure):
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(failure.message).font(Typography.meta).foregroundStyle(Palette.warnText)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        Button(FleetCopy.retry) { Task { await store.loadDependencyCandidates() } }
          .font(Typography.meta.weight(.semibold)).foregroundStyle(Palette.accentText)
          .frame(minHeight: 36).buttonStyle(.plain)
      }
    case let .loaded(all):
      let candidates = all.filter { $0.id != editor.scheduleId }
      let knownIDs = Set(candidates.map(\.id))
      let unknownIDs = editor.dependsOn.filter { !knownIDs.contains($0) && $0 != editor.scheduleId }.sorted()
      if candidates.isEmpty && unknownIDs.isEmpty {
        Text(FleetCopy.dependsOnEmpty).font(Typography.meta).foregroundStyle(Palette.dim2)
      } else {
        VStack(spacing: 0) {
          ForEach(candidates) { candidate in
            let selected = editor.dependsOn.contains(candidate.id)
            Button {
              if selected { editor.dependsOn.remove(candidate.id) }
              else if editor.dependsOn.count < FleetLimits.maxDependencies { editor.dependsOn.insert(candidate.id) }
            } label: {
              HStack(spacing: 8) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                  .font(.system(size: 18)).foregroundStyle(selected ? Palette.accent : Palette.dim2)
                VStack(alignment: .leading, spacing: 2) {
                  Text(candidate.name).font(Typography.reply).foregroundStyle(Palette.fg).lineLimit(2)
                  Text(FleetPresentation.trigger(candidate.draft.trigger))
                    .font(Typography.meta).foregroundStyle(Palette.dim2).lineLimit(1)
                }
                Spacer(minLength: 0)
              }
              .frame(minHeight: 48).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("fleet-dependency-\(candidate.id)")
          }
          ForEach(unknownIDs, id: \.self) { id in
            Button {
              editor.dependsOn.remove(id)
            } label: {
              HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill").font(.system(size: 18)).foregroundStyle(Palette.accent)
                Text(FleetCopy.dependencyMissing(id)).font(Typography.reply).foregroundStyle(Palette.fg).lineLimit(2)
                Spacer(minLength: 0)
                Image(systemName: "xmark.circle").foregroundStyle(Palette.dim)
              }
              .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(FleetCopy.dependencyMissing(id))，\(FleetCopy.removeDependency)")
          }
        }
      }
    }
  }
}
