import SwiftUI

// A read belongs to the input that launched it. Its binding follows explicit
// merges and live session handoffs without retaining the old screen.
@MainActor
final class DraftPhotoRead {
  private let id = UUID()
  private var destination: Binding<AppModel.ComposerDraft>?
  private var reader: Task<Void, Never>?
  private(set) var deadline: Task<Void, Never>?

  @discardableResult
  static func start(into draft: Binding<AppModel.ComposerDraft>, count: Int, timeout: Duration = .seconds(60),
                    read: @escaping @MainActor (Int) async throws -> Data?,
                    encode: @escaping @MainActor (Data, Int) -> Data?) -> Task<Void, Never>? {
    guard count > 0, !draft.wrappedValue.isReadingPhotos else { return nil }
    let selected = min(count, max(0, DraftAttachment.maxCount - draft.wrappedValue.attachments.count))
    let job = DraftPhotoRead()
    job.destination = draft
    draft.wrappedValue.photoReadIssue = nil
    draft.wrappedValue.photoReads[job.id] = job
    let task = Task { @MainActor [weak job] in
      var loaded: [Data] = []
      var issue = selected < count ? ConnectionCopy.ignoredExtraImages : nil
      for index in 0..<selected {
        guard !Task.isCancelled else { return }
        do {
          if let data = try await read(index) { loaded.append(data) }
          else { issue = ConnectionCopy.unreadableImage }
        } catch { issue = ConnectionCopy.imageReadFailed(error.localizedDescription) }
      }
      guard !Task.isCancelled else { return }
      job?.finish { value in
        if let issue { value.photoReadIssue = issue }
        for (index, data) in loaded.enumerated() {
          let budget = DraftAttachment.imageBudget(usedBytes: value.attachments.reduce(0) { $0 + $1.data.count },
                                                   remainingImages: loaded.count - index)
          guard let jpeg = encode(data, budget) else { value.photoReadIssue = ConnectionCopy.imageBudgetFailed; continue }
          let image = DraftAttachment(kind: .image, name: "photo-\(value.attachments.count + 1).jpg",
                                      mimeType: "image/jpeg", data: jpeg)
          if let error = image.additionIssue(to: value.attachments) { value.photoReadIssue = error }
          else { value.attachments.append(image) }
        }
      }
    }
    job.reader = task
    job.deadline = Task { @MainActor [weak job] in
      do { try await Task.sleep(for: timeout) } catch { return }
      job?.cancel(reason: ConnectionCopy.photoReadTimedOut)
    }
    return task
  }

  func cancel(reason: String = ConnectionCopy.photoReadCancelled) {
    reader?.cancel()
    finish { $0.photoReadIssue = reason }
  }

  private func finish(_ update: (inout AppModel.ComposerDraft) -> Void) {
    guard let draft = destination else { return }
    // A cloud transfer may ignore cancellation. Release the draft immediately
    // and ignore that transfer if it ever returns.
    destination = nil
    deadline?.cancel()
    reader = nil
    var value = draft.wrappedValue
    guard value.photoReads.removeValue(forKey: id) != nil else { return }
    update(&value)
    draft.wrappedValue = value
  }
}
