import SwiftUI
import RemoteTransport

struct RemoteQuestionSheet: View {
  let request: G0Transport.RunQuestionRequest
  let subtitle: String
  let submitting: Bool
  let error: String?
  let onAnswer: ([String: String]) -> Void
  let onCancel: () -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  // Index-keyed local state: duplicate question wording must not collapse two
  // prompts into one answer field. The wire map is keyed by wording below.
  @State private var answers: [Int: String]
  @State private var selections: [Int: Set<String>]

  init(request: G0Transport.RunQuestionRequest, subtitle: String, submitting: Bool, error: String?,
       onAnswer: @escaping ([String: String]) -> Void, onCancel: @escaping () -> Void) {
    self.request = request
    self.subtitle = subtitle
    self.submitting = submitting
    self.error = error
    self.onAnswer = onAnswer
    self.onCancel = onCancel
    _answers = State(initialValue: [:])
    _selections = State(initialValue: [:])
  }

  private func answerValue(at index: Int, question: G0Transport.RunQuestionPrompt) -> String {
    if question.multiSelect {
      let selected = selections[index] ?? []
      return question.options.map(\.label).filter(selected.contains).joined(separator: ", ")
    }
    return answers[index] ?? ""
  }

  private func hasAnswer(at index: Int, question: G0Transport.RunQuestionPrompt) -> Bool {
    let value = answerValue(at: index, question: question)
    if question.inputMode != nil {
      return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    return !value.isEmpty
  }

  private var duplicateQuestionConflict: Bool {
    var seen: [String: String] = [:]
    for (index, question) in request.questions.enumerated() {
      guard hasAnswer(at: index, question: question) else { continue }
      let value = answerValue(at: index, question: question)
      if let existing = seen[question.question], existing != value { return true }
      seen[question.question] = value
    }
    return false
  }

  private var complete: Bool {
    !duplicateQuestionConflict && request.questions.enumerated().allSatisfy { index, question in
      hasAnswer(at: index, question: question)
    }
  }

  private var resolvedAnswers: [String: String] {
    guard !duplicateQuestionConflict else { return [:] }
    var resolved: [String: String] = [:]
    for (index, question) in request.questions.enumerated() {
      guard hasAnswer(at: index, question: question) else { continue }
      resolved[question.question] = answerValue(at: index, question: question)
    }
    return resolved
  }

  private static let duplicateConflictMessage = "存在重复标题且回答不同的问题，当前协议无法同时提交，请统一回答或在 Mac 端处理"

  var body: some View {
    VStack(spacing: 0) {
      SheetHeader(title: SheetCopy.questionTitle, subtitle: subtitle)
      Rectangle().fill(Palette.border3).frame(height: 1)
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          Text(request.questionKind == "permission" ? SheetCopy.permission : SheetCopy.input)
            .font(Typography.meta.weight(.medium)).foregroundStyle(Palette.warnText)
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(Palette.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
          ForEach(Array(request.questions.enumerated()), id: \.offset) { index, question in
            VStack(alignment: .leading, spacing: 10) {
              if !question.header.isEmpty && !question.question.contains(question.header) {
                Text(question.header).font(Typography.groupLabel).foregroundStyle(Palette.dim2)
              }
              Text(question.question).font(Typography.reply.weight(.medium)).foregroundStyle(Palette.fg)
              if question.inputMode != nil {
                Group {
                  if question.inputMode == "multiline" {
                    TextEditor(text: textBinding(index))
                      .scrollContentBackground(.hidden).frame(minHeight: 120)
                  } else {
                    TextField(SheetCopy.inputPlaceholder, text: textBinding(index))
                  }
                }
                .font(Typography.reply).foregroundStyle(Palette.fg).padding(12).frame(minHeight: 44)
                .background(Palette.main, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Palette.border, lineWidth: 1))
                .accessibilityIdentifier("question-input-\(index)")
              } else if question.multiSelect {
                ForEach(question.options, id: \.label) { option in
                  Button {
                    var selected = selections[index] ?? []
                    if selected.contains(option.label) { selected.remove(option.label) } else { selected.insert(option.label) }
                    selections[index] = selected
                  } label: {
                    optionRow(option, selected: (selections[index] ?? []).contains(option.label),
                              multiple: true)
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel(option.label)
                  .accessibilityValue((selections[index] ?? []).contains(option.label) ? SheetCopy.optionSelected : SheetCopy.optionNotSelected)
                  .accessibilityHint(SheetCopy.toggleOption)
                  .accessibilityAddTraits((selections[index] ?? []).contains(option.label) ? .isSelected : [])
                }
              } else if question.options.count >= 6 {
                Picker(SheetCopy.chooseOption, selection: textBinding(index)) {
                  Text(SheetCopy.chooseOption).tag("")
                  ForEach(question.options, id: \.label) { option in
                    Text(option.label).tag(option.label)
                  }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("question-picker-\(index)")
                if let selected = selectedOption(at: index, for: question) {
                  selectedOptionPreview(selected)
                }
              } else {
                // Short option lists stay visible at once, one tap to choose.
                ForEach(question.options, id: \.label) { option in
                  Button { answers[index] = option.label } label: {
                    optionRow(option, selected: answers[index] == option.label, multiple: false)
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel(option.label)
                  .accessibilityValue(answers[index] == option.label ? SheetCopy.optionSelected : SheetCopy.optionNotSelected)
                  .accessibilityAddTraits(answers[index] == option.label ? .isSelected : [])
                }
              }
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(16)
      }
      VStack(spacing: 10) {
        if duplicateQuestionConflict {
          Text(Self.duplicateConflictMessage).font(Typography.meta).foregroundStyle(Palette.bad)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("question-duplicate-conflict")
        }
        if let error {
          Text(error).font(Typography.meta).foregroundStyle(Palette.bad)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        QuestionActionsLayout(stacked: dynamicTypeSize.isAccessibilitySize) {
            Button(action: onCancel) {
              Text(SheetCopy.cancelRequest).font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.fg)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Palette.panel, in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(Palette.border2, lineWidth: 1))
                .contentShape(RoundedRectangle(cornerRadius: 14))
            }
            .disabled(submitting).accessibilityIdentifier("question-cancel")
            Button { onAnswer(resolvedAnswers) } label: {
              Text(submitting ? SheetCopy.submitting : SheetCopy.submit)
                .font(Typography.rowTitle.weight(.semibold)).foregroundStyle(Palette.onAccent)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Palette.accentFill, in: RoundedRectangle(cornerRadius: 14))
                .opacity(submitting || !complete ? 0.5 : 1)
                .contentShape(RoundedRectangle(cornerRadius: 14))
            }
            .disabled(submitting || !complete).accessibilityIdentifier("question-submit")
        }
        .buttonStyle(.plain)
      }
      .padding(16)
    }
    .background(Palette.panel2)
    .presentationBackground(Palette.panel2)
    .presentationDragIndicator(.visible)
  }

  private func textBinding(_ index: Int) -> Binding<String> {
    Binding(get: { answers[index] ?? "" }, set: { answers[index] = $0 })
  }

  private func selectedOption(at index: Int, for question: G0Transport.RunQuestionPrompt) -> G0Transport.RunQuestionOption? {
    guard let answer = answers[index], !answer.isEmpty else { return nil }
    return question.options.first { $0.label == answer }
  }

  private func selectedOptionPreview(_ option: G0Transport.RunQuestionOption) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(option.label).font(Typography.rowTitle.weight(.medium)).foregroundStyle(Palette.fg)
      if !option.description.isEmpty {
        Text(option.description).font(Typography.meta).foregroundStyle(Palette.dim2)
      }
      if let preview = option.preview, !preview.isEmpty {
        Text(preview).font(Typography.codeBlock).foregroundStyle(Palette.dim2)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 14).padding(.vertical, 12)
    .background(Palette.accentSoft, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Palette.accent, lineWidth: 1))
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(option.label)，\(SheetCopy.optionSelected)")
  }

  private func optionRow(_ option: G0Transport.RunQuestionOption, selected: Bool, multiple: Bool) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Group {
        if multiple {
          Image(systemName: selected ? "checkmark.square.fill" : "square")
        } else {
          ZStack {
            Circle().stroke(lineWidth: 1.5)
            Circle().padding(4).opacity(selected ? 1 : 0)
              .scaleEffect(reduceMotion || selected ? 1 : 0.5)
          }
        }
      }
      .frame(width: 18, height: 18).accessibilityHidden(true)
      .foregroundStyle(selected ? Palette.accent : Palette.dim2).padding(.top, 1)
      VStack(alignment: .leading, spacing: 4) {
        Text(option.label).font(Typography.reply.weight(.medium)).foregroundStyle(Palette.fg)
        if !option.description.isEmpty {
          Text(option.description).font(Typography.meta).foregroundStyle(Palette.dim2)
        }
        if let preview = option.preview {
          Text(preview).font(Typography.codeBlock).foregroundStyle(Palette.dim2)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 14).padding(.vertical, 12)
    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
    .background(selected ? Palette.accentSoft : Palette.main, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12)
      .stroke(selected ? Palette.accent : Palette.border, lineWidth: selected ? 1.5 : 1))
    .contentShape(RoundedRectangle(cornerRadius: 12))
    .animation(Motion.animation(.confirm, reduceMotion: reduceMotion), value: selected)
  }
}

// Preserve the default 1:1.4 widths, but measure intrinsic text height at every text size.
private struct QuestionActionsLayout: Layout {
  let stacked: Bool

  private func sizes(width: CGFloat, subviews: Subviews) -> [CGSize] {
    subviews.enumerated().map { index, view in
      let proposedWidth = stacked ? width : (width - 10) * (index == 0 ? 1 : 1.4) / 2.4
      return view.sizeThatFits(.init(width: proposedWidth, height: nil))
    }
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? subviews.map { $0.sizeThatFits(.unspecified).width }.reduce(10, +)
    let measured = sizes(width: width, subviews: subviews)
    return CGSize(width: width, height: stacked ? measured.reduce(10) { $0 + $1.height } : measured.map(\.height).max() ?? 0)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let measured = sizes(width: bounds.width, subviews: subviews)
    var origin = bounds.origin
    for (index, view) in subviews.enumerated() {
      let size = measured[index]
      view.place(at: origin, anchor: .topLeading, proposal: .init(width: size.width, height: stacked ? size.height : bounds.height))
      if stacked { origin.y += size.height + 10 } else { origin.x += size.width + 10 }
    }
  }
}
