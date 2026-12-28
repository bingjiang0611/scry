import XCTest

// Fixtures never touch a relay or a Provider.
final class ComposerDeadEndUITests: XCTestCase {
  private var app: XCUIApplication!

  override func setUp() {
    super.setUp()
    continueAfterFailure = false
    app = XCUIApplication()
  }

  private func launch(_ route: String, extra: [String] = []) {
    app.launchArguments = ["-uiPreview", "-connected", "-uiMockData", "-route", route] + extra
    app.launch()
    XCTAssertTrue(app.descendants(matching: .any)["message-input"].waitForExistence(timeout: 20))
  }

  func testFolderSheetAsksTheHostInsteadOfSpinningForever() {
    launch("new", extra: ["-uiMockDirectoriesIdle"])
    let folder = app.buttons["project-control"]
    XCTAssertTrue(folder.waitForExistence(timeout: 10), "no folder control on the new-session composer")
    folder.tap()
    let directory = app.buttons.containing(.staticText, identifier: "/Users/demo/Projects/scry").firstMatch
    XCTAssertTrue(directory.waitForExistence(timeout: 10))
    XCTAssertTrue(directory.isHittable)
    XCTAssertFalse(app.staticTexts["读取文件夹…"].exists)
    directory.tap()
    XCTAssertTrue(app.buttons.containing(.staticText, identifier: "/Users/demo/Projects/scry/apps").firstMatch.waitForExistence(timeout: 5))
  }

  func testBlockedSendExplainsItselfAndRecovers() {
    // `-uiForceStalePermission` injects the state at its source: the host offers no
    // permission matching the restored choice. Re-reading cannot resolve it.
    launch("transcript", extra: ["-uiForceStalePermission"])
    let reason = app.staticTexts["send-blocked-reason"]
    XCTAssertTrue(reason.waitForExistence(timeout: 15), "a blocked send still shows no reason")
    XCTAssertTrue(reason.label.hasPrefix("现在无法发送："), "reason was not framed: \(reason.label)")
    let recover = app.buttons["使用默认设置"]
    XCTAssertTrue(recover.waitForExistence(timeout: 10), "the block offers no recovery that can succeed")
    recover.tap()
    XCTAssertTrue(reason.waitForNonExistence(timeout: 15), "恢复默认设置 left the send blocked")
  }

  func testFailedRotomControlsRetryKeepsDraftAndRequiresPermission() {
    launch("chat", extra: ["-uiMockRotomControlsRetry"])
    XCTAssertTrue(app.staticTexts["所选 Provider 设置不可用"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["使用默认设置"].exists)
    let retry = app.buttons["重试"]
    XCTAssertTrue(retry.waitForExistence(timeout: 5))
    let input = app.descendants(matching: .any)["message-input"].firstMatch
    input.tap()
    input.typeText("Rotom retry")
    app.buttons["收起键盘"].tap()
    XCTAssertFalse(app.buttons["send-button"].isEnabled)
    retry.tap()
    XCTAssertTrue(retry.waitForNonExistence(timeout: 5))
    let access = app.buttons["permission-recovery-button"]
    XCTAssertTrue(access.waitForExistence(timeout: 5))
    XCTAssertTrue(access.label.contains("本机完全访问"))
    XCTAssertFalse(app.buttons["send-button"].isEnabled)
    XCTAssertEqual(input.value as? String, "Rotom retry")
    access.tap()
    XCTAssertTrue(app.buttons["send-button"].isEnabled)
    XCTAssertEqual(input.value as? String, "Rotom retry")
  }

  func testNativeModelPickerExposesAutomaticModel() {
    launch("transcript", extra: ["-uiMockManyModels"])
    app.buttons["model-effort-control"].tap()
    let picker = app.buttons["model-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 10))
    picker.tap()
    let auto = app.buttons["自动模型"]
    XCTAssertTrue(auto.waitForExistence(timeout: 10))
    auto.tap()
    XCTAssertTrue(picker.label.contains("自动模型"),
                  "selecting 自动模型 must stick; picker was \(picker.label)")
  }
}
