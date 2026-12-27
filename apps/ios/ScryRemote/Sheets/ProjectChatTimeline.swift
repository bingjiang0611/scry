import SwiftUI
import RemoteTransport

struct ProjectChatTasks: View {
  let snapshot: G0Transport.ProjectChatSnapshot
  let onOpen: (G0Transport.ProjectChatTask) -> Void

  var body: some View {
    ScrollView(.horizontal) {
      LazyHStack(spacing: 8) {
        Text(ProjectChatCopy.taskCount(snapshot.tasks.count))
          .font(Typography.groupLabel).foregroundStyle(Palette.dim)
        ForEach(snapshot.tasks, id: \.taskId) { task in
          Button { onOpen(task) } label: {
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 3) {
                Text(task.title.isEmpty ? ProjectChatCopy.taskFallback : task.title)
                  .font(Typography.rowTitle.weight(.medium)).lineLimit(1)
                Text(ProjectChatCopy.taskDetail(task))
                  .font(Typography.meta).lineLimit(2)
                  .foregroundStyle(task.blocker == nil ? Palette.dim : Palette.warnText)
                if task.conversationId == nil {
                  Text(ProjectChatCopy.cannotOpenTask).font(Typography.meta).foregroundStyle(Palette.dim2)
                }
              }
              if task.conversationId != nil {
                Image(systemName: Symbol.chevron).font(Typography.meta).foregroundStyle(Palette.dim2)
              }
            }
            .frame(maxWidth: 240, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 5)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          }
          .buttonStyle(HomeRowButtonStyle()).disabled(task.conversationId == nil)
          .accessibilityIdentifier("project-task-\(task.taskId)")
        }
        if snapshot.hasMore {
          Text(ProjectChatCopy.moreTasks).font(Typography.meta)
            .foregroundStyle(Palette.dim).frame(maxWidth: 150)
        }
      }
      .padding(.horizontal, 16).padding(.vertical, 6)
    }
    .fixedSize(horizontal: false, vertical: true)
    .scrollIndicators(.hidden)
    .accessibilityIdentifier("project-chat-tasks")
  }
}

struct ProjectChatTimeline: View {
  let reader: ProjectChatReader
  let focused: Bool
  let followRequest: Int
  @Binding var following: Bool
  let loadEarlier: () -> Void
  @Environment(RemoteRunStore.self) private var run
  @State private var olderRequest = 0
  @State private var splitPlans: [String: [Int: ConversationSplitPlan]] = [:]

  private var revision: String {
    let activity = focused ? "\(run.generation)-\(run.output.count)-\(run.output.last?.id ?? -1)-\(run.lifecycle)" : ""
    return "\(reader.revision)-\(activity)"
  }

  private var turns: [(String, ConversationTurn)] {
    guard let history = reader.history else { return [] }
    return history.entries(focused: focused ? run : nil).map { entry in
      switch entry {
      case .history(let slot, let turn):
        return ("history-\(slot)",
                ConversationTurn(prompt: turn.userText.isEmpty ? nil : turn.userText, runId: turn.runId,
                  entries: ConversationEntry.group(turn.items, kind: \.kind, text: \.text), archived: true))
      case .focused(let prompt):
        var live = ConversationTurn.focused(run)
        if live.prompt == nil { live.prompt = prompt }
        if run.terminalDrainCompleted { live.notice = ConversationCopy.liveCache }
        return ("focused-\(run.generation)", live)
      }
    }
  }

  var body: some View {
    let display = turns
    ConversationScrollView(revision: revision, stopFollowingRequest: olderRequest,
                           followLatestRequest: followRequest, onFollowingChange: { following = $0 }) {
      if let issue = reader.olderFailure {
        Notice(text: ProjectChatCopy.failure(issue), warning: true)
      }
      if let history = reader.history, history.offset > 0 {
        Button(reader.loadingOlder ? ConversationCopy.olderHistory : ConversationCopy.loadOlderHistory) {
          olderRequest += 1
          loadEarlier()
        }
        .buttonStyle(.bordered)
        .disabled(reader.loadingOlder || reader.refreshing)
        .accessibilityIdentifier("project-chat-older")
      }
      if reader.history?.partial == true {
        Text(ProjectChatCopy.partial).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
      if display.isEmpty && reader.history?.total == 0 && reader.session?.activeRunId == nil {
        let isRoot = reader.session?.task == nil
        EmptyState(title: isRoot ? ProjectChatCopy.empty : ProjectChatCopy.noHistory,
                   detail: isRoot ? ProjectChatCopy.emptyDetail : nil, symbol: Symbol.bubble, size: .card)
      }
      ForEach(display.flatMap { id, turn in
        turn.withSplitPlans(splitPlans[id] ?? [:]).rows(id: id)
      }) { row in
        // A managed conversation can change providers. History does not
        // attribute each turn to the provider selected for the next send.
        row.environment(\.conversationProvider, row.id.turn.hasPrefix("history-")
          ? ProjectChatCopy.archivedReply : run.activeSessionIdentity.map { ConnectionCopy.providerLabel($0.providerId) } ?? "")
      }
    }
    .task(id: revision) {
      await ConversationTurn.refreshSplitBlocks(for: display) { splitPlans = $0 }
    }
  }
}
