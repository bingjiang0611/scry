import XCTest

final class FleetScheduleUITests: XCTestCase {
  private let app = XCUIApplication()

  private func openSchedule(completed: Bool = false) {
    continueAfterFailure = false
    app.launchArguments = ["-uiPreview", "-connected", "-uiMockData", "-route", "fleet", "-uiMockFleet"]
    if completed { app.launchArguments.append("-uiFleetCompleted") }
    app.launch()
    XCTAssertTrue(app.staticTexts["工作区日检"].waitForExistence(timeout: 15))
  }

  private func openMenu() {
    let menu = app.buttons["fleet-schedule-more-sample"]
    XCTAssertTrue(menu.waitForExistence(timeout: 5))
    menu.tap()
    XCTAssertTrue(app.buttons["删除"].waitForExistence(timeout: 5))
  }

  func testReplayedPauseShowsCurrentHostState() {
    openSchedule()
    openMenu()
    app.buttons["暂停"].tap()
    let retry = app.buttons["fleet-retry"]
    XCTAssertTrue(retry.waitForExistence(timeout: 5))
    retry.tap()
    XCTAssertTrue(app.staticTexts["Mac 更新的日检"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.staticTexts["已暂停「工作区日检」"].exists)
    XCTAssertFalse(retry.exists)
    openMenu()
    XCTAssertTrue(app.buttons["暂停"].exists)
    XCTAssertFalse(app.buttons["恢复"].exists)
  }

  func testCompletedScheduleRetainsHistoryAndManualActions() {
    openSchedule(completed: true)
    XCTAssertTrue(app.buttons["立即运行"].isEnabled)
    XCTAssertTrue(app.buttons["运行历史"].isEnabled)
    XCTAssertFalse(app.buttons["编辑"].exists)
    openMenu()
    XCTAssertFalse(app.buttons["暂停"].exists)
    XCTAssertFalse(app.buttons["恢复"].exists)
  }

  func testFilterChangeKeepsTheOriginalPauseReceipt() {
    openSchedule()
    openMenu()
    app.buttons["暂停"].tap()
    let retry = app.buttons["fleet-retry"]
    XCTAssertTrue(retry.waitForExistence(timeout: 5))
    let filters = app.segmentedControls["fleet-filter"]
    filters.buttons["已暂停"].tap()
    XCTAssertTrue(app.staticTexts["没有已暂停的定时任务"].waitForExistence(timeout: 5))
    filters.buttons["全部"].tap()
    XCTAssertTrue(app.staticTexts["Mac 更新的日检"].waitForExistence(timeout: 5))
    retry.tap()
    XCTAssertTrue(app.staticTexts["Mac 已确认原操作，请以刷新后的任务列表为准。"].waitForExistence(timeout: 5))
    XCTAssertFalse(retry.exists)
    XCTAssertTrue(app.staticTexts["Mac 更新的日检"].exists)
  }
}
