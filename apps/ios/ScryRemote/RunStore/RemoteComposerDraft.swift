import Foundation

struct DraftAttachment: Identifiable, Equatable {
  enum Kind { case image, text }
  let id = UUID()
  let kind: Kind
  let name: String
  let mimeType: String
  let data: Data

  var wireValue: RemoteRunClient.Attachment {
    .init(kind: kind == .image ? .image : .text, name: name, mimeType: mimeType,
          dataBase64: data.base64EncodedString(), size: data.count)
  }

  // Inline payloads use the same limits during import and outbox recovery.
  static let maxCount = 4
  static let maxEachBytes = 512 * 1024
  static let maxTotalBytes = 700 * 1024

  func additionIssue(to existing: [DraftAttachment]) -> String? {
    guard existing.count < Self.maxCount else { return ConnectionCopy.attachmentCountLimit }
    guard !name.isEmpty && name.utf16.count <= 160 else { return ConnectionCopy.attachmentNameLimit }
    guard data.count <= Self.maxEachBytes else { return ConnectionCopy.attachmentSizeLimit(name) }
    guard existing.reduce(data.count, { $0 + $1.data.count }) <= Self.maxTotalBytes else {
      return ConnectionCopy.attachmentTotalLimit
    }
    return nil
  }

  // Each image gets an even share of the budget still free for the images
  // left in this batch. A fixed per-image target let the first two or three
  // photos consume the whole 700 KB and the rest were rejected.
  static func imageBudget(usedBytes: Int, remainingImages: Int) -> Int {
    min(maxEachBytes, max(0, maxTotalBytes - usedBytes) / max(1, remainingImages))
  }
}

extension AppModel {
  struct ComposerDraft {
    var text = ""
    var attachments: [DraftAttachment] = []
    var photoReads: [UUID: DraftPhotoRead] = [:]
    var photoReadIssue: String?
    var isReadingPhotos: Bool { !photoReads.isEmpty }
    var isEmpty: Bool { text.isEmpty && attachments.isEmpty && !isReadingPhotos }

    mutating func merge(_ other: ComposerDraft) -> String? {
      let original = text.trimmingCharacters(in: .whitespacesAndNewlines)
      let incoming = other.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !incoming.isEmpty && original != incoming {
        text = original.isEmpty ? other.text : text + "\n\n" + other.text
      }
      // Match each existing copy at most once so intentional duplicates in
      // the recovered message survive without duplicating the whole draft.
      var unmatched = attachments
      for item in other.attachments {
        if let index = unmatched.firstIndex(where: {
          $0.kind == item.kind && $0.name == item.name && $0.mimeType == item.mimeType && $0.data == item.data
        }) {
          unmatched.remove(at: index)
          continue
        }
        if let issue = item.additionIssue(to: attachments) { return issue }
        attachments.append(item)
      }
      photoReads.merge(other.photoReads) { current, _ in current }
      photoReadIssue = photoReadIssue ?? other.photoReadIssue
      return nil
    }
  }
}
