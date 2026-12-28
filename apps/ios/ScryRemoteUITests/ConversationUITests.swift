import XCTest

// DEBUG fixtures never connect to a relay or run a Provider. These tests use
// native coordinate hit-testing/typing, not programmatic SwiftUI actions.
final class ConversationUITests: XCTestCase {
  private var app: XCUIApplication!

  override func setUp() {
    super.setUp()
    continueAfterFailure = false
    app = XCUIApplication()
  }

  private func launch(_ route: String, mock: Bool = true, extra: [String] = []) {
    app.launchArguments = ["-uiPreview", "-connected", "-route", route] +
      (mock ? ["-uiMockData"] : []) + extra
    app.launch()
    XCTAssertTrue(app.descendants(matching: .any)["message-input"].waitForExistence(timeout: 15))
    if route == "new" { XCTAssertTrue(app.staticTexts["新建会话"].exists) }
    if route == "transcript" { XCTAssertTrue(app.staticTexts["重构远程会话列表并统一信息层级"].exists) }
  }

  private func capture(_ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  func testPairingParseFailureIsActionableWithCollapsedTechnicalDetail() {
    app.launchArguments = ["-uiPreview", "-route", "pair", "-pairCode", "not-a-scry-code"]
    app.launch()
    XCTAssertTrue(app.staticTexts["这不是 Scry 配对码。请在 Mac 的 Scry 中重新打开“连接 iPhone”并扫描二维码。"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.staticTexts["badPrefix"].exists)
    XCTAssertTrue(app.buttons["技术详情"].exists)
    app.buttons["技术详情"].tap()
    XCTAssertTrue(app.staticTexts["badPrefix"].waitForExistence(timeout: 5))
  }

  func testHistoryFailureExposesEvidenceDetailsFromStatusStrip() {
    launch("transcript", extra: ["-uiMockHistoryFailure"])
    XCTAssertTrue(app.staticTexts["历史同步失败，显示上次内容，正在重试"].waitForExistence(timeout: 5))
    app.buttons["详情"].tap()
    XCTAssertTrue(app.navigationBars["历史证据"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["中继连接已关闭（1009 message too big）"].exists)
  }

  func testSettingsGroupsConnectionLocalDataAndSecurity() {
    app.launchArguments = ["-uiPreview", "-connected", "-uiMockData", "-route", "settings"]
    app.launch()
    XCTAssertTrue(app.staticTexts["连接"].waitForExistence(timeout: 5))
    scrollToSetting(app.buttons["清除本机会话缓存"])
    XCTAssertTrue(app.staticTexts["本地数据"].exists)
    scrollToSetting(app.buttons["清除本机配对"])
    XCTAssertTrue(app.staticTexts["安全"].exists)
  }

  private func scrollToSetting(_ setting: XCUIElement) {
    for _ in 0..<4 {
      if setting.exists && setting.isHittable { return }
      app.swipeUp()
    }
    XCTAssertTrue(setting.exists && setting.isHittable, app.debugDescription)
  }

  func testSettingsDoesNotOfferANoopPermissionButton() {
    app.launchArguments = ["-uiPreview", "-connected", "-uiMockData", "-route", "settings"]
    app.launch()
    XCTAssertTrue(app.staticTexts["连接"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "默认权限")).firstMatch.exists)
    scrollToSetting(app.buttons["重新配对, 替换此设备的远程授权"])
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "默认权限")).firstMatch.exists)
    capture("settings-no-dead-permission-entry")
  }

  func testRepeatedPromptDoesNotHideDetachedOutput() {
    launch("transcript", extra: ["-uiMockDetachedRepeatedPrompt"])
    XCTAssertTrue(app.staticTexts["旧轮回答"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["新轮实时输出"].exists)
    capture("detached-repeated-prompt-keeps-live-output")
  }

  func testRecoveredChatKeepsReconciledEarlierTurns() {
    launch("chat", extra: ["-uiMockReconciledChat"])
    XCTAssertTrue(app.staticTexts["恢复前的问题"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts.matching(identifier: "恢复前的回答").count, 1)
    XCTAssertTrue(app.staticTexts["下一轮回答"].exists)
    capture("recovered-chat-keeps-previous-turn")
  }

  func testQRPairingHasNoAccountGate() {
    app.launchArguments = ["-uiPreview", "-route", "pair"]
    app.launch()
    XCTAssertTrue(app.buttons["扫描配对码"].waitForExistence(timeout: 10))
    XCTAssertFalse(app.buttons["粘贴配对码"].exists)
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'Apple'")).firstMatch.exists)
    capture("qr-only-pairing")
  }

  func testSessionStatusAndReadOnlyWorkspaceBrowser() {
    launch("transcript", extra: ["-uiWorkspaceFixture", "-uiMockRunning"])
    // Design A: the run state is one strip above the composer, not a button row.
    let strip = app.descendants(matching: .any)["session-runtime-status"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10))
    XCTAssertTrue(strip.staticTexts["运行中"].exists)
    XCTAssertGreaterThanOrEqual(app.buttons["session-status-action"].frame.height, 44)
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "更多选项")).firstMatch.tap()
    app.buttons["项目文件与 Diff"].tap()
    XCTAssertTrue(app.buttons["README.md"].waitForExistence(timeout: 10))
    app.buttons["README.md"].tap()
    let source = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "# Project fixture")).firstMatch
    XCTAssertTrue(source.waitForExistence(timeout: 10))
    XCTAssertTrue(source.label.contains("Read-only preview"))
    let export = app.buttons["remote-file-export"]
    XCTAssertTrue(export.exists)
    // The new export toolbar sits above the source; the body still starts
    // immediately below it rather than being vertically centered.
    XCTAssertLessThan(source.frame.minY, export.frame.maxY + 40)
    capture("workspace-file")
    app.navigationBars.buttons.element(boundBy: 0).tap()
    app.buttons["未提交 Diff"].tap()
    XCTAssertTrue(app.staticTexts["+new"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["-old"].exists)
    capture("workspace-diff")
    app.buttons["完成"].tap()
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "更多选项")).firstMatch.tap()
    XCTAssertTrue(app.buttons["项目文件与 Diff"].exists)
  }

  func testUnauthorizedWorkspaceIsNotAnEmptyDirectory() {
    launch("transcript", extra: ["-uiWorkspaceFixture", "-uiWorkspaceDenied"])
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "更多选项")).firstMatch.tap()
    app.buttons["项目文件与 Diff"].tap()
    XCTAssertTrue(app.staticTexts["无法访问此文件夹"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts["请在宿主的 Scry 中核对项目授权。"].exists)
    XCTAssertFalse(app.staticTexts["此目录为空"].exists)
    XCTAssertFalse(app.buttons["重新读取目录"].exists)
  }

  func testToolAndReasoningDisclosure() {
    launch("transcript")
    let groups = app.buttons.matching(identifier: "tool-group-toggle")
    XCTAssertTrue(groups.firstMatch.waitForExistence(timeout: 5))
    XCTAssertGreaterThan(groups.count, 0)
    let group = groups.element(boundBy: groups.count - 1)
    for _ in 0..<6 {
      if group.isHittable { break }
      app.scrollViews["conversation-scroll"].swipeDown()
    }
    XCTAssertTrue(group.isHittable)
    XCTAssertEqual(group.value as? String, "已折叠")
    group.tap()
    XCTAssertEqual(group.value as? String, "已展开")
    let tool = app.buttons.matching(identifier: "tool-detail-toggle").matching(NSPredicate(format: "label CONTAINS %@", "编辑 HomeView.swift")).firstMatch
    XCTAssertTrue(tool.waitForExistence(timeout: 5))
    XCTAssertEqual(tool.value as? String, "已折叠")
    capture("transcript-collapsed")
    tool.tap()
    XCTAssertEqual(tool.value as? String, "已展开")
    XCTAssertTrue(app.staticTexts["编辑 HomeView.swift"].exists)
    tool.tap()
    XCTAssertEqual(tool.value as? String, "已折叠")

    let reasonings = app.buttons.matching(identifier: "reasoning-toggle")
    func latestVisible(_ query: XCUIElementQuery) -> XCUIElement? {
      query.allElementsBoundByIndex.last(where: { $0.isHittable })
    }
    for _ in 0..<6 {
      if latestVisible(reasonings) != nil { break }
      app.scrollViews["conversation-scroll"].swipeDown()
    }
    guard let reasoning = latestVisible(reasonings) else { return XCTFail("No visible reasoning control") }
    XCTAssertEqual(reasoning.value as? String, "已折叠")
    reasoning.tap()
    // Expanding a row can unmount an older one. Resolve the current control
    // from its state and confirm the actual contents after each interaction.
    let detail = app.staticTexts["先对齐信息架构，再调整视觉密度。"]
    XCTAssertTrue(detail.waitForExistence(timeout: 5))
    let expanded = NSPredicate(format: "value == %@", "已展开")
    let openedReasoning = reasonings.matching(expanded).firstMatch
    XCTAssertTrue(openedReasoning.isHittable)
    openedReasoning.tap()
    XCTAssertTrue(detail.waitForNonExistence(timeout: 5))
    XCTAssertEqual(latestVisible(reasonings)?.value as? String, "已折叠")
    let openedGroup = groups.matching(expanded).firstMatch
    XCTAssertTrue(openedGroup.isHittable)
    openedGroup.tap()
    XCTAssertTrue(tool.waitForNonExistence(timeout: 5))
    XCTAssertEqual(latestVisible(groups)?.value as? String, "已折叠")
  }

  func testKeyboardAndModelControlsPreserveDraft() {
    launch("new")
    let input = app.descendants(matching: .any)["message-input"]
    XCTAssertFalse(app.buttons["发送"].isEnabled)
    input.tap()
    let draft = "Review the current changes\nKeep evidence visible"
    input.typeText(draft)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["发送"].isEnabled)
    XCTAssertTrue(app.buttons["发送"].isHittable)
    XCTAssertLessThan(app.buttons["发送"].frame.maxY, app.keyboards.firstMatch.frame.minY)
    capture("composer-keyboard")
    app.buttons["收起键盘"].tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 1), "键盘没有收起")
    XCTAssertEqual(input.value as? String, draft)
    let model = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "模型 ")).firstMatch
    XCTAssertGreaterThanOrEqual(model.frame.height, 44)
    model.tap()
    let picker = app.buttons["model-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 5))
    picker.tap()
    let choice = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "示例模型 A")).firstMatch
    XCTAssertTrue(choice.waitForExistence(timeout: 5))
    choice.tap()
    XCTAssertTrue(picker.label.contains("示例模型 A"))
    app.otherElements["PopoverDismissRegion"].tap()
    XCTAssertEqual(input.value as? String, draft)
    XCTAssertFalse(app.keyboards.firstMatch.exists)
    capture("composer-model-selected")
  }

  func testOfflineComposerCannotSend() {
    launch("chat", mock: false)
    let input = app.descendants(matching: .any)["message-input"]
    XCTAssertFalse(input.isEnabled)
    let send = app.buttons["send-button"]
    XCTAssertTrue(send.exists)
    XCTAssertFalse(send.isEnabled)
    XCTAssertEqual(send.label, "发送")
    XCTAssertFalse(app.staticTexts["send-blocked-reason"].exists)
    XCTAssertTrue(app.descendants(matching: .any)["session-runtime-status"].staticTexts["未连接 Mac，暂时无法发送"].exists)
    capture("offline-chat")
  }

  // Design A: a run reads the same whether this phone or the Mac started it,
  // and the state lives in one strip, not in the turn or the composer.
  func testRunStatusIsTheSameForPhoneAndMacRuns() {
    for origin in ["-uiMockRunning", "-uiMockMacRun"] {
      launch("transcript", extra: [origin])
      let strip = app.descendants(matching: .any)["session-runtime-status"]
      XCTAssertTrue(strip.waitForExistence(timeout: 10), origin)
      XCTAssertTrue(strip.staticTexts["运行中"].exists, origin)
      XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "session-runtime-status").count, 1, origin)
      XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Mac 上正在")).firstMatch.exists, origin)
      // Stop still needs a second confirmation, with one wording for both.
      app.buttons["session-status-action"].tap()
      XCTAssertTrue(app.staticTexts["停止这次运行？"].waitForExistence(timeout: 5), origin)
      capture("stop-confirm\(origin)")
      app.terminate()
    }
  }

  func testFailedStopStillOffersConfirmationBackedRetry() {
    for origin in ["-uiMockRunning", "-uiMockMacRun"] {
      launch("transcript", extra: [origin, "-uiMockStopFailure"])
      XCTAssertTrue(app.staticTexts["停止请求结果未知，可再次点击停止"].waitForExistence(timeout: 5))
      app.buttons["session-status-action"].tap()
      XCTAssertTrue(app.staticTexts["停止这次运行？"].waitForExistence(timeout: 5))
      app.terminate()
    }
  }

  func testTurnDetailsDoNotInventMissingUsage() {
    launch("transcript", extra: ["-uiMockFailed"])
    app.staticTexts["有办法不会收吗 不然每次回来看代码都要重新等待 jdtls 加载"].press(forDuration: 1)
    XCTAssertTrue(app.staticTexts["本轮详情"].waitForExistence(timeout: 5))
    // A native context menu can expose read-only Text as a disabled button.
    let usage = app.descendants(matching: .any)["用量 · Mac 未提供"]
    XCTAssertTrue(usage.waitForExistence(timeout: 5))
    XCTAssertEqual(usage.label, "用量 · Mac 未提供")
    if usage.elementType == .button { XCTAssertFalse(usage.isEnabled) }
    XCTAssertTrue(app.descendants(matching: .any)["Run · mock-run-visual-only"].exists)
    XCTAssertTrue(app.buttons["复制"].isHittable)
    capture("turn-details")
  }

  func testQuestionStripReopensTheSheet() {
    launch("transcript", extra: ["-uiMockRunning", "-uiMockQuestion"])
    let sheetTitle = app.staticTexts["需要你决定"]
    XCTAssertTrue(sheetTitle.waitForExistence(timeout: 10))
    app.swipeDown(velocity: .fast)
    let strip = app.descendants(matching: .any)["session-runtime-status"]
    XCTAssertTrue(strip.waitForExistence(timeout: 5))
    XCTAssertTrue(strip.staticTexts["需要你决定"].exists)
    // The global question banner stays hidden while this strip shows the question.
    XCTAssertFalse(app.buttons["任务正在等待你的决定 · 查看"].exists)
    capture("question-strip")
    app.buttons["session-status-action"].tap()
    XCTAssertTrue(sheetTitle.waitForExistence(timeout: 5))
  }

  func testFailedTurnKeepsItsOutcomeInTheTurn() {
    launch("transcript", extra: ["-uiMockFailed"])
    let outcome = app.scrollViews["conversation-scroll"].descendants(matching: .any)["turn-outcome"]
    XCTAssertTrue(outcome.waitForExistence(timeout: 10))
    XCTAssertEqual(outcome.label, "运行失败")
    XCTAssertTrue(outcome.isHittable)
    capture("failed-turn")
  }

  func testHistoryIsCompleteByScrollingWithoutDisclosure() {
    launch("transcript", extra: ["-uiMockContinuousHistory"])
    XCTAssertFalse(app.buttons["阅读全文"].exists)
    XCTAssertFalse(app.buttons["显示本轮较早内容"].exists)
    XCTAssertFalse(app.buttons["查看更早的消息"].exists)

    let markers = ["长回复末尾", "五百字之后的标题", "列表项目", "let answer = 42", "长回复开头",
                   "本轮第 1 段内容", "技能和mcp不用检测数量了 点击进入的时候再加载吧 这样可以节省性能",
                   "最早一轮的用户输入"]
    var seen = Set<String>()
    var promptLabel: String?
    let scroll = app.scrollViews["conversation-scroll"]
    let longPrompt = app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "用户输入末尾")).firstMatch
    for _ in 0..<24 {
      let viewport = scroll.frame.intersection(app.frame)
      func visible(_ element: XCUIElement) -> Bool {
        element.exists && !element.frame.intersection(viewport).isEmpty && element.isHittable
      }
      for marker in markers where !seen.contains(marker) && visible(app.staticTexts[marker]) {
        seen.insert(marker)
      }
      if promptLabel == nil && visible(longPrompt) { promptLabel = longPrompt.label }
      if seen.count == markers.count && promptLabel != nil { break }
      scroll.swipeDown()
    }
    XCTAssertEqual(seen, Set(markers), "所有轮次和长回复应直接出现在连续滚动中")
    XCTAssertEqual(promptLabel, String(repeating: "完整用户输入。", count: 90) + "用户输入末尾")
    XCTAssertFalse(app.staticTexts["# 长回复开头"].exists)
    capture("history-continuous-scroll-oldest")
  }

  func testReadingOlderMessagesStaysPutWhenReasoningExpands() {
    launch("transcript")
    let scroll = app.scrollViews["conversation-scroll"]
    let marker = app.staticTexts["请检查 iOS 远程首页的信息层级，并给出可以直接落地的修改。"]
    for _ in 0..<6 {
      if marker.isHittable && app.buttons["回到最新"].exists { break }
      scroll.swipeDown()
    }
    XCTAssertTrue(marker.isHittable)
    XCTAssertTrue(app.buttons["回到最新"].exists)
    let before = marker.frame.minY
    let reasoning = app.buttons["reasoning-toggle"].firstMatch
    reasoning.tap()
    XCTAssertEqual(reasoning.value as? String, "已展开")
    XCTAssertEqual(marker.frame.minY, before, accuracy: 2, "展开旧回复不能被底部锚点拉回最新消息")
    XCTAssertTrue(app.buttons["回到最新"].exists)
    capture("older-reading-position-after-expansion")
  }

  func testOpeningAndSendingFromOlderMessagesGoToLatest() {
    for route in ["chat", "transcript"] {
      launch(route, extra: route == "chat" ? ["-uiMockLongOutput"] : ["-uiMockFirstScreen"])
      let tail = app.staticTexts[route == "chat" ? "实时回复末尾" : "完整内容末尾"]
      let tailVisible = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in tail.exists && tail.isHittable }, object: tail)
      XCTAssertEqual(XCTWaiter.wait(for: [tailVisible], timeout: 15), .completed,
                     "进入会话后应直接看到末尾，包括异步解析的长 Markdown")
      let scroll = app.scrollViews["conversation-scroll"]
      scroll.swipeDown()
      XCTAssertTrue(app.buttons["回到最新"].waitForExistence(timeout: 5))
      let input = app.descendants(matching: .any)["message-input"]
      input.tap()
      input.typeText("滚动定位回归")
      app.buttons["发送"].tap()
      let reply = app.staticTexts["这是 DEBUG 视觉预览回复；没有连接 Provider，也没有写入真实 ledger。"]
      let replyVisible = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in reply.exists && reply.isHittable }, object: reply)
      XCTAssertEqual(XCTWaiter.wait(for: [replyVisible], timeout: 5), .completed,
                     "从旧消息处发送，也必须恢复跟随最新消息")
      XCTAssertFalse(app.buttons["回到最新"].exists)
      capture("\(route)-send-returns-to-latest")
    }
  }

  func testHistoryUpdatesWhenMacStartsAfterOpeningInactiveSession() {
    launch("transcript", extra: ["-uiMockContinuousHistory", "-uiMockMacStartsLater"])
    XCTAssertTrue(app.staticTexts["Mac 后来新增的用户输入"].waitForExistence(timeout: 8))
    let reply = app.staticTexts["Mac 后来新增的回复"]
    let replyVisible = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in reply.exists && reply.isHittable }, object: reply)
    XCTAssertEqual(XCTWaiter.wait(for: [replyVisible], timeout: 5), .completed)
    capture("history-mac-starts-after-opening")
  }

  func testMarkdownTableInLiveOutputAndHistory() {
    for route in ["chat", "transcript"] {
      launch(route, extra: ["-uiMockMarkdownTable"] + (route == "transcript" ? ["-uiMockMarkdownHistory"] : []))
      let table = app.scrollViews["markdown-table"]
      XCTAssertTrue(table.waitForExistence(timeout: 10))
      XCTAssertTrue(app.staticTexts["问题"].isHittable)
      XCTAssertTrue(app.staticTexts["文件树扫描太慢"].isHittable, "单元格应解析粗体而不是显示星号")
      XCTAssertFalse(app.staticTexts["|---|:---:|---:|"].exists)
      XCTAssertTrue(app.staticTexts["表格之后的正文"].isHittable)
      let first = app.staticTexts["问题"]
      let firstColumn = first.frame
      let last = app.staticTexts["判断"]
      let lastCell = app.staticTexts["两者争用磁盘 IO"]
      // Inline code remains part of the SwiftUI Text, including its full cell label.
      let longCell = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "reload_tree.bg.scan")).firstMatch
      XCTAssertGreaterThan(longCell.frame.height, 40, "长单元格应换行而不是截断")
      capture("markdown-\(route)-left")
      table.swipeLeft()
      // XCTest may report the app idle before the horizontal scroll has decelerated.
      // One gesture must reveal both cells and move the first column.
      let revealed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
        last.isHittable && lastCell.isHittable && first.frame.minX < firstColumn.minX
      }, object: table)
      XCTAssertEqual(XCTWaiter.wait(for: [revealed], timeout: 2), .completed,
        "\(route) 宽表格必须能横向滑动到最后一列。首列 \(firstColumn) → \(first.frame)，末列 \(last.frame)，表格 \(table.frame)")
      XCTAssertTrue(last.isHittable)
      XCTAssertTrue(lastCell.isHittable)
      XCTAssertLessThan(first.frame.minX, firstColumn.minX)
      capture("markdown-\(route)-right")
      table.swipeRight()
      let restored = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in first.isHittable }, object: table)
      XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 2), .completed, "\(route) 应能滑回首列")
      XCTAssertTrue(first.isHittable)
    }
  }

  func testSlashCommandInsertion() {
    launch("chat", extra: ["-uiMockSlash"])
    let input = app.descendants(matching: .any)["message-input"]
    XCTAssertEqual(input.value as? String, "/")
    let command = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "/review")).firstMatch
    XCTAssertTrue(command.waitForExistence(timeout: 5))
    app.buttons["刷新斜杠命令"].tap()
    XCTAssertTrue(command.waitForExistence(timeout: 5))
    XCTAssertTrue(command.isHittable)
    command.tap()
    XCTAssertEqual(input.value as? String, "/review ")
    capture("slash-command-inserted")
  }

  func testSentImageAttachmentOpensPreview() {
    launch("chat")
    let thumbnail = app.buttons["查看 home-reference.png"]
    if !thumbnail.exists || !thumbnail.isHittable { app.scrollViews["conversation-scroll"].swipeDown() }
    XCTAssertTrue(thumbnail.waitForExistence(timeout: 5))
    XCTAssertTrue(thumbnail.isHittable)
    thumbnail.tap()
    let close = app.buttons["关闭预览"]
    XCTAssertTrue(close.waitForExistence(timeout: 5))
    XCTAssertTrue(app.images["home-reference.png"].exists)
    capture("sent-image-preview")
    close.tap()
    XCTAssertTrue(thumbnail.waitForExistence(timeout: 5))
  }
}
