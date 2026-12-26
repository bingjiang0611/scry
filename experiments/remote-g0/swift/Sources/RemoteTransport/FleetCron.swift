import Foundation

public enum FleetCronIssue: Equatable, Sendable {
  case empty
  case tooLong
  case fieldCount
  case emptyField
  case emptyListItem
  case invalidValue
  case invalidRange
  case invalidStep
  case multipleSteps
  case stepRequiresRange
}

public enum FleetCronValidation: Equatable, Sendable {
  case valid(normalized: String)
  case invalid(FleetCronIssue)
}

private enum FleetCronTables {
  static let monthNumbers: [String: Int] = [
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12
  ]
  static let weekdayNumbers: [String: Int] = [
    "SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6
  ]
  static let ranges: [ClosedRange<Int>] = [0...59, 0...23, 1...31, 1...12, 0...7]
}

public extension G0Transport {
  static func validateFleetCron(_ expression: String, maxLength: Int = 128) -> FleetCronValidation {
    let trimmed = expression.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return .invalid(.empty) }
    guard trimmed.count <= maxLength else { return .invalid(.tooLong) }
    let fields = trimmed.split(whereSeparator: \.isWhitespace).map(String.init)
    guard fields.count == 5 else { return .invalid(.fieldCount) }
    for (index, field) in fields.enumerated() {
      if let issue = fleetCronFieldIssue(field, fieldIndex: index) { return .invalid(issue) }
    }
    return .valid(normalized: fields.joined(separator: " "))
  }

  private static func fleetCronFieldIssue(_ field: String, fieldIndex: Int) -> FleetCronIssue? {
    guard !field.isEmpty else { return .emptyField }
    let items = field.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    for item in items {
      guard !item.isEmpty else { return .emptyListItem }
      let slashParts = item.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
      guard slashParts.count <= 2 else { return .multipleSteps }
      let base = slashParts[0]
      let hasStep = slashParts.count == 2
      if hasStep {
        guard let step = asciiDigits(slashParts[1]), step > 0 else { return .invalidStep }
      }
      if base == "*" { continue }
      if base.contains("-") {
        let bounds = base.split(separator: "-", omittingEmptySubsequences: false).map(String.init)
        guard bounds.count == 2, !bounds[0].isEmpty, !bounds[1].isEmpty else { return .invalidRange }
        guard let start = fleetCronValue(bounds[0], fieldIndex: fieldIndex),
              let end = fleetCronValue(bounds[1], fieldIndex: fieldIndex) else { return .invalidValue }
        guard start <= end else { return .invalidRange }
        continue
      }
      if hasStep { return .stepRequiresRange }
      guard fleetCronValue(base, fieldIndex: fieldIndex) != nil else { return .invalidValue }
    }
    return nil
  }

  private static func fleetCronValue(_ raw: String, fieldIndex: Int) -> Int? {
    if let number = asciiDigits(raw) {
      guard FleetCronTables.ranges[fieldIndex].contains(number) else { return nil }
      return number
    }
    guard raw.unicodeScalars.count == 3, raw.unicodeScalars.allSatisfy(isAsciiLetter) else { return nil }
    let name = raw.uppercased()
    if fieldIndex == 3 { return FleetCronTables.monthNumbers[name] }
    if fieldIndex == 4 { return FleetCronTables.weekdayNumbers[name] }
    return nil
  }

  private static func asciiDigits(_ value: String) -> Int? {
    guard !value.isEmpty, value.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }) else { return nil }
    return Int(value)
  }

  private static func isAsciiLetter(_ scalar: Unicode.Scalar) -> Bool {
    let value = scalar.value
    return (value >= 65 && value <= 90) || (value >= 97 && value <= 122)
  }
}
