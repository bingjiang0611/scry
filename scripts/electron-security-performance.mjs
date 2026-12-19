import assert from 'node:assert/strict'

export async function exerciseProductionPerformance(smokeContext) {
  const { evaluate, cdp, workspace, secondWorkspace } = smokeContext

    const measurement = await evaluate(`(async () => {
      const waitFor = async (read, label) => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const result = await read()
          if (result) return result
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        throw new Error('Performance IPC timed out: ' + label)
      }
      const initial = await window.scry.llmPerformanceSummary()
      if (initial.sessions.length !== 0) throw new Error('Fresh instance invented running sessions')
      const first = await window.scry.start({ providerId: 'codex', cwd: ${JSON.stringify(workspace)}, prompt: 'llm performance smoke' })
      const second = await window.scry.start({ providerId: 'codex', cwd: ${JSON.stringify(secondWorkspace)}, prompt: 'llm performance smoke' })
      const active = await waitFor(async () => {
        const runs = await window.scry.activeRuns()
        return runs.length === 2 && runs.every(run => run.llmPerformance?.firstOutputWaitMs != null) ? runs : null
      }, 'main observer snapshots')
      const sampled = await window.scry.llmPerformanceSummary()
      if (sampled.sessions.length !== 2 || !sampled.sessions.every(session => session.outputStarted && session.providerId === 'codex'))
        throw new Error('Main registry/observer session mismatch: ' + JSON.stringify(sampled))
      // Speed comes only from the run's own per-call observation, never from the summary itself.
      const speeds = active.map(run => run.llmPerformance.apiTokensPerSecond ?? null).sort()
      if (JSON.stringify(sampled.sessions.map(session => session.tokensPerSecond ?? null).sort()) !== JSON.stringify(speeds))
        throw new Error('Main synthesized session speed: ' + JSON.stringify(sampled))
      await window.scry.focusRun(null)
      if ((await window.scry.llmPerformanceSummary()).sessions.length !== 2) throw new Error('Focus removed background runs')
      return { runIds: [first.runId, second.runId], running: sampled.sessions.length }
    })()`)
    const point = await evaluate(`(async () => {
      const toggle = document.querySelector('.sb-workbench-toggle')
      if (toggle?.getAttribute('aria-expanded') === 'false') {
        toggle.click()
        const deadline = Date.now() + 5000
        while (document.querySelector('.sb-workbench-drawer-inner')?.inert !== false || document.querySelector('.sb-workbench-drawer').getAnimations({ subtree: true }).length > 0 || (document.querySelector('.sb-nav .sb-navitem')?.getBoundingClientRect().height ?? 0) < 24) {
          if (Date.now() > deadline) throw new Error('Workbench drawer did not expand')
          await new Promise(resolve => setTimeout(resolve, 16))
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      }
      const node = document.querySelector('.sb-navitem:nth-of-type(1)')
      if (!node) throw new Error('Production analytics entry missing')
      node.focus()
      const box = node.getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
    const page = await evaluate(`(async () => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const view = document.querySelector('.analytics-page')
        if (document.querySelector('.llm-perf-modal, .sb-navitem[title="LLM 性能"]')) throw new Error('The removed performance modal is still reachable')
        if (view && view.querySelector('.analytics-tabs [aria-selected="true"]')?.textContent === 'LLM 性能'
          && view.querySelector('#analytics-comparison h2')?.textContent === '模型对比'
          && view.querySelector('.analytics-empty')?.textContent.includes('这段时间没有在 Scry 里运行')) {
          // 页面要有可访问名：aria-labelledby 必须指向页面里真实的标题元素。
          const named = view.getAttribute('aria-labelledby')
          const title = named ? document.getElementById(named) : null
          if (!title || !title.textContent.trim()) throw new Error('Analytics page lost its accessible name')
          return { defaultTab: 'LLM 性能', labelled: title.textContent.trim() }
        }
        await new Promise(requestAnimationFrame)
      }
      throw new Error('Production analytics page did not load real IPC history: ' + (document.querySelector('.analytics-page')?.textContent ?? document.body.innerText).slice(0, 600))
    })()`)
    assert.deepEqual(page, { defaultTab: 'LLM 性能', labelled: '分析' })
    const terminal = await evaluate(`(async () => {
      for (const runId of ${JSON.stringify(measurement.runIds)}) await window.scry.stop(runId)
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const summary = await window.scry.llmPerformanceSummary()
        const history = await window.scry.llmPerformanceHistory()
        const view = document.querySelector('.analytics-page')
        if (summary.sessions.length === 0 && history.rows.length === 2) {
          if (!history.rows.every(row => row.failed && row.performance.firstOutputWaitMs != null && row.performance.networkConfiguration && row.performance.tokenTimingSource !== 'provider_api'))
            throw new Error('Failed rounds lost evidence or fabricated API timing')
          // 只有失败轮次的模型不成行，也不会画出性能点。
          if (view.querySelector('.analytics-table.is-models tbody tr, .analytics-point')) throw new Error('Stopped rounds were drawn as performance')
          if (/—|所选：/.test(view.textContent)) throw new Error('Placeholder dash or removed model label is visible')
          return { historyRounds: history.rows.length, networkSources: history.rows.map(row => row.performance.networkConfiguration.source) }
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error('Live production page did not clear stopped runs or refresh owned history: ' + JSON.stringify({
        summary: await window.scry.llmPerformanceSummary(), history: await window.scry.llmPerformanceHistory(),
        page: document.querySelector('.analytics-page')?.textContent
      }))
    })()`)

    console.log(JSON.stringify({ productionPerformance: { ...measurement, ...terminal }, page }))
    cdp.close()
    return
}
