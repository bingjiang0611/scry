export async function exerciseOverviewDensity(contents, screenshotPath) {
  const css = await contents.insertCSS(`
    body > #root > :not(#overview) { display: none !important; }
    #overview { position: fixed; inset: 0; width: 380px; }
    #overview > .overview-dossier { width: 100%; height: 100%; }
  `)
  const results = []
  const click = async (selector) => {
    const point = await contents.executeJavaScript(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)}), r = node.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      if (!node.contains(document.elementFromPoint(x, y))) throw new Error('Overview control obscured: ' + ${JSON.stringify(selector)});
      return { x, y };
    })()`)
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
    await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  }
  try {
    for (const theme of ['dark', 'light']) for (const width of [380, 340, 535]) {
      await contents.executeJavaScript(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.querySelector('#overview').style.width = '${width}px'`)
      // 组内列宽下限 88px：窄面板降到两列，宽面板回到四列，都不截断标签。
      const expectedTurnColumns = width >= 500 ? 4 : width >= 360 ? 3 : 2
      const geometry = await contents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const header = rect('.ov-topbar'), context = rect('.ctx-gauge'), metrics = rect('.overview-metric-grid');
        const session = rect('.overview-scroll-content > .panel-section'), tabs = rect('.overview-data-tabs');
        const firstTurn = rect('.turn-call-row');
        resolve({ headerHeight: header.height, contextGap: context.top - header.bottom,
          sessionGap: session.top - metrics.bottom, tabsGap: tabs.top - session.bottom,
          firstTurnTop: firstTurn.top, overflow: document.querySelector('.ov-scroll').scrollWidth > ${width},
          columns: getComputedStyle(document.querySelector('.overview-metric-grid')).gridTemplateColumns.split(' ').length,
          turnColumns: getComputedStyle(document.querySelector('.turn-call-groups')).gridTemplateColumns.split(' ').length,
          truncatedTurnLabels: Array.from(document.querySelectorAll('.turn-call-kind')).filter(label => { const text = document.createRange(); text.selectNodeContents(label); return text.getBoundingClientRect().width > label.clientWidth + 0.5 }).map(label => label.textContent),
          turnRowRadius: getComputedStyle(document.querySelector('.turn-call-row')).borderRadius,
          turnRowBackground: getComputedStyle(document.querySelector('.turn-call-row')).backgroundColor,
          turnChipRadius: getComputedStyle(document.querySelector('.turn-call-group')).borderRadius,
          turnChipCornerShape: getComputedStyle(document.querySelector('.turn-call-group')).getPropertyValue('corner-shape'),
          hasRealDataLabel: document.querySelector('.overview-panel-title em')?.textContent?.includes('本机真实数据') ?? false,
          hasVerdictLine: document.querySelector('.overview-verdict-line') != null,
          callCountLabel: document.querySelector('.overview-panel-title em')?.textContent ?? '',
          expectedTurnColumns: ${expectedTurnColumns},
          contextUnknown: !document.querySelector('.ctx-track') && document.querySelector('.ctx-copy').textContent.trim() === '未取得上下文占用数据',
          leadFontSize: getComputedStyle(document.querySelector('.overview-metric.lead > strong')).fontSize,
          metricLabelTransform: getComputedStyle(document.querySelector('.overview-metric.lead + .overview-metric > span')).textTransform,
          metricCount: document.querySelectorAll('.overview-metric').length,
          hasInputOutput: Array.from(document.querySelectorAll('.overview-metric > span')).some(label => label.textContent === '输入 / 输出'),
          hasTitleSubtitle: document.querySelector('.overview-panel-title span') != null,
          hasTurnFootnote: document.querySelector('.turn-calls-section > .psrc') != null });
      })))`)
      if (screenshotPath && theme === 'dark' && width === 380) {
        const image = await contents.capturePage({ x: 0, y: 0, width, height: 650 })
        require('node:fs').writeFileSync(screenshotPath, image.toPNG())
      }
      if (geometry.headerHeight > 48 || geometry.contextGap > 16 || geometry.sessionGap > 16 || geometry.tabsGap > 12 || geometry.firstTurnTop > 460 || geometry.overflow || geometry.columns !== 2 || geometry.turnColumns !== geometry.expectedTurnColumns || geometry.truncatedTurnLabels.length > 0 || geometry.turnRowRadius !== '12px' || geometry.turnRowBackground === 'rgba(0, 0, 0, 0)' || geometry.turnChipRadius !== '8px' || geometry.turnChipCornerShape !== 'round' || geometry.hasRealDataLabel || geometry.hasVerdictLine || geometry.callCountLabel !== '2 次调用' || !geometry.contextUnknown || geometry.leadFontSize !== '24px' || geometry.metricLabelTransform !== 'none' || geometry.metricCount !== 3 || geometry.hasInputOutput || geometry.hasTitleSubtitle || geometry.hasTurnFootnote) {
        throw new Error('Overview density ' + theme + '/' + width + ': ' + JSON.stringify(geometry))
      }
      results.push({ theme, width, ...geometry })
    }
    contents.focus()
    if (!await contents.executeJavaScript(`document.querySelector('.overview-session-count').textContent === '0' && document.querySelector('.overview-session-id-toggle').textContent === '01a10000…0000abcd'`)) throw new Error('Session summary did not show the observed zero and shortened ID')
    await click('.overview-session-scope > button')
    if (!await contents.executeJavaScript(`document.activeElement.matches('.overview-session-scope > button') && getComputedStyle(document.querySelector('.overview-session-scope [role="tooltip"]')).visibility === 'visible'`)) throw new Error('Focused scope tooltip is unavailable')
    const tooltipPoint = await contents.executeJavaScript(`(() => { const r = document.querySelector('.overview-session-scope [role="tooltip"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    contents.sendInputEvent({ type: 'mouseMove', ...tooltipPoint })
    await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    if (!await contents.executeJavaScript(`getComputedStyle(document.querySelector('.overview-session-scope [role="tooltip"]')).visibility === 'visible'`)) throw new Error('Scope tooltip disappeared while the pointer moved into its content')
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    if (!await contents.executeJavaScript(`getComputedStyle(document.querySelector('.overview-session-scope [role="tooltip"]')).visibility === 'hidden'`)) throw new Error('Escape did not dismiss the scope tooltip')
    contents.sendInputEvent({ type: 'mouseMove', x: 0, y: 0 })
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
    const scopeFocus = await contents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      idFocused: document.activeElement.matches('.overview-session-id-toggle'),
      tooltip: getComputedStyle(document.querySelector('.overview-session-scope [role="tooltip"]')).visibility,
      active: document.activeElement.outerHTML
    }))))`)
    if (!scopeFocus.idFocused || scopeFocus.tooltip !== 'hidden') throw new Error('Scope keyboard navigation: ' + JSON.stringify(scopeFocus))
    await click('.overview-session-id-toggle')
    if (!await contents.executeJavaScript(`!document.querySelector('.overview-session-full-id').hidden && document.querySelector('.overview-session-full-id').textContent === '01a10000-1111-7000-8000-00000000abcd'`)) throw new Error('Native ID expansion lost the full session ID')
    // Fake only the typed clipboard boundary: never overwrite the user's real clipboard.
    await contents.executeJavaScript(`window.scry.copyText = async text => { document.querySelector('#overview').dataset.copied = text; return true }; true`)
    await click('.overview-session-copy')
    if (!await contents.executeJavaScript(`document.querySelector('#overview').dataset.copied === '01a10000-1111-7000-8000-00000000abcd' && document.querySelector('.overview-session-notice[role="status"]').textContent === '已复制完整 sessionId'`)) throw new Error('Copy did not send the full ID through the typed boundary')
    await contents.executeJavaScript(`window.scry.copyText = async () => { throw new Error('fixture clipboard failure') }; true`)
    await click('.overview-session-copy')
    if (!await contents.executeJavaScript(`document.querySelector('.overview-session-notice[role="alert"]').textContent === '复制未完成，请展开 ID 后手动选择'`)) throw new Error('Copy failure was hidden or reported as success')
    await click('#overview-session-tab')
    if (!await contents.executeJavaScript(`document.querySelector('#overview-session-tab').getAttribute('aria-selected') === 'true' && !document.querySelector('#overview-session-panel').hidden && document.querySelector('#overview-turns-panel').hidden`)) {
      throw new Error('Overview native tab click did not select session data')
    }
    if (!await contents.executeJavaScript(`!document.querySelector('#overview-session-panel').textContent.includes('本会话 Token 用量') && !document.querySelector('#overview-session-panel .pstats') && document.querySelector('#overview-file-footprint') != null && document.querySelector('#overview .overview-metric-grid') != null`)) {
      throw new Error('Overview retained the redundant token section or removed adjacent evidence')
    }
    // The shared Tabs primitive uses a roving tabindex: only the selected tab is in the Tab order,
    // and arrow keys move focus and selection together (DESIGN.md, Tabs).
    if (!await contents.executeJavaScript(`document.activeElement.id === 'overview-session-tab' && document.querySelector('#overview-turns-tab').tabIndex === -1`)) throw new Error('Overview tabs lost the roving tab order')
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Left' })
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Left' })
    await contents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    if (!await contents.executeJavaScript(`document.activeElement.id === 'overview-turns-tab'`)) throw new Error('Overview keyboard focus did not reach turns tab')
    if (!await contents.executeJavaScript(`document.activeElement.id === 'overview-turns-tab' && document.querySelector('#overview-turns-tab').getAttribute('aria-selected') === 'true' && !document.querySelector('#overview-turns-panel').hidden && document.querySelector('#overview-session-tab').tabIndex === -1`)) throw new Error('Overview keyboard tab return failed')
    // Fixture controls change the session; the interactions above use native input.
    await contents.executeJavaScript(`document.querySelector('#context-start').click(); true`)
    await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    if (!await contents.executeJavaScript(`document.querySelector('.overview-session-full-id').hidden && !document.querySelector('.overview-session-notice') && document.querySelector('.overview-session-count').textContent === '0'`)) throw new Error('Session switch retained expanded ID, copy feedback or a stale count')
    await contents.executeJavaScript(`document.querySelector('#context-compact').click(); true`)
    // Busy summaries intentionally sample every 200 ms; wait for the observed count, not a fixed frame count.
    const waitFor = async (condition, message) => {
      const deadline = Date.now() + 5000
      while (!await contents.executeJavaScript(condition)) {
        if (Date.now() > deadline) throw new Error(message)
        await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(resolve))')
      }
    }
    await waitFor(`document.querySelector('.overview-session-count').textContent === '1'`, 'Confirmed compaction did not update the numeric count')
    const waitForMetric = expected => waitFor(
      `Array.from(document.querySelectorAll('.overview-metric')).some(node => node.textContent === ${JSON.stringify(expected)})`,
      'Overview usage metric missing: ' + expected
    )
    await waitForMetric('缓存命中率 · 累计50.0%')
    await contents.executeJavaScript(`document.querySelector('#context-update').click(); true`)
    await waitForMetric('缓存命中率 · 累计75.0%')
    await contents.executeJavaScript(`document.querySelector('#usage-finish').click(); true`)
    await waitForMetric('缓存命中率60.0%')
    await waitForMetric('Credit2.50')
    results.push({ liveCache: ['50.0%', '75.0%'], finalCache: '60.0%', credits: '2.50' })

    await contents.executeJavaScript(`document.querySelector('#long-overview').click(); true`)
    await waitFor(`document.querySelector('.turn-calls-section h4 .more')?.textContent === '100 轮'
      && document.querySelector('.turn-call-preview')?.textContent === 'Update module 0'
      && document.querySelector('[aria-controls="turn-files-1"]')?.checkVisibility()`, 'First turn missing in long overview')
    await contents.executeJavaScript(`document.querySelectorAll('.turn-call-open')[49].focus({ preventScroll: true })`)
    await waitFor(`document.activeElement.textContent === 'T50'
      && document.querySelector('[aria-controls="turn-files-50"]')?.checkVisibility()`, 'Missing focused turn details')
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
    await waitFor(`document.activeElement.getAttribute('aria-controls') === 'turn-timing-50'`, 'Tab skipped T50 controls')
    const lastFiles = '[aria-controls="turn-files-100"]'
    const scrollToLast = async () => {
      await waitFor(`(() => {
        const scroll = document.querySelector('#overview .ov-scroll')
        scroll.scrollTop = scroll.scrollHeight
        return document.querySelector('${lastFiles}')?.checkVisibility()
      })()`, 'Last turn unavailable after scrolling')
    }
    await scrollToLast()
    await click(`.turn-call-row:has(${lastFiles}) .turn-call-open`)
    await waitFor(`document.querySelector('#selection').dataset.clicks === '1'
      && JSON.parse(document.querySelector('#selection').textContent).id === 'run-99'`, 'T100 did not select its Bash event')
    await click(lastFiles)
    const expanded = `document.querySelector('${lastFiles}')?.getAttribute('aria-expanded') === 'true'
      && document.querySelectorAll('#turn-files-100 .turn-file-row').length === 11
      && document.querySelector('#turn-files-100 [title="/repo/src/module-99/file-9.ts"]')?.checkVisibility()`
    await waitFor(expanded, 'T100 did not expand its file evidence')
    await contents.executeJavaScript(`document.querySelector('#overview .ov-scroll').scrollTop = 0`)
    await click('#overview-session-tab')
    await waitFor(`document.querySelector('#overview-file-footprint')?.checkVisibility()
      && document.querySelectorAll('#overview-file-footprint .filerow').length === 1100`, 'Session footprint incomplete')
    const coverage = await contents.executeJavaScript(`document.querySelector('#overview-file-footprint .covrow').innerText`)
    if (!coverage.includes('先读 800/1000') || !coverage.includes('含 ~800 Bash 推断') || !coverage.includes('200 无先读证据')) {
      throw new Error('Long overview coverage: ' + coverage)
    }
    await click('#overview-turns-tab')
    await scrollToLast()
    await waitFor(expanded, 'Tab switch lost T100 file details')
    results.push({ coverage })
    return results
  } finally { await contents.removeInsertedCSS(css) }
}
