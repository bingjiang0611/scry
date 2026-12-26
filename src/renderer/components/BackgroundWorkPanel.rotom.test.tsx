import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BackgroundWork } from '@shared/background-work'
import { backgroundWorkStatus } from '../background-work-status'
import { PiTaskState } from '../../main/providers/pi-task-state'
import { BackgroundWorkPanel } from './BackgroundWorkPanel'

const rotomWork = (overrides: Partial<BackgroundWork> = {}): BackgroundWork => ({
  providerId: 'rotom' as never,
  phase: 'working',
  quiet: false,
  coverage: 'partial',
  taskStop: 'unavailable',
  lastEventAt: 0,
  tasks: [{
    taskId: 'task-9f8e7d6c5b4a', toolUseId: 'call-1', tool: 'Agent', kind: 'subagent',
    description: '[prompt redacted]', observedAt: 0, state: 'running', canInspect: true
  }],
  ...overrides
})

describe('BackgroundWorkPanel Rotom tasks', () => {
  it('shows Rotom attribution and a stable public title instead of a redaction placeholder', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork()} />)
    expect(html).toContain('Rotom')
    expect(html).not.toMatch(/redacted/i)
    expect(html).toContain('子 Agent · 6c5b4a')
    expect(html).toContain('data-task-id="task-9f8e7d6c5b4a"')
    expect(html).toContain('aria-label="查看 子 Agent · 6c5b4a 的输出"')
    expect(html).not.toContain('停止任务')
  })

  it('distinguishes a temporarily lost task from ended work and keeps it non-terminal for the user', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      phase: 'waiting', taskStop: 'available',
      tasks: [{ ...rotomWork().tasks[0]!, state: 'lost', status: 'unconfirmed', canStop: true }]
    })} />)
    expect(html).toContain('data-status="lost"')
    expect(html).toContain('已失联')
    expect(html).not.toContain('状态未知')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('停止任务')
  })

  it('renders a real process loss projected through backgroundWork as lost, not as unconfirmed unknown', () => {
    const state = new PiTaskState({ providerId: 'rotom' })
    state.applySnapshot({
      generatedAt: 1, omittedRuns: 0,
      runs: [{ id: 'task-9f8e7d6c5b4a', attemptId: 'attempt-1', kind: 'subagent', state: 'running', label: 'worker' }]
    }, 1, { source: 'bridge', complete: true, scope: { kind: 'session' }, runId: 'run' })
    state.lose(2)
    const work = state.backgroundWork(2, 'waiting')
    expect(work.tasks[0]).toMatchObject({ originRunId: 'run', state: 'lost', canStop: false, canInspect: false })
    expect(work.tasks[0]?.status).toBeUndefined()
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={work} />)
    expect(html).toContain('data-status="lost"')
    expect(html).toContain('已失联')
    expect(html).not.toContain('状态未知')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('停止任务')
  })

  it('renders an unconfirmed task from real evidence loss of confidence as unknown, not lost', () => {
    const state = new PiTaskState({ providerId: 'rotom' })
    state.applySnapshot({
      generatedAt: 1, omittedRuns: 0,
      runs: [{ id: 'task-9f8e7d6c5b4a', attemptId: 'attempt-1', kind: 'subagent', state: 'running', label: 'worker' }]
    }, 1, { source: 'bridge', complete: true, scope: { kind: 'session' }, runId: 'run' })
    state.clearWidget(2)
    const work = state.backgroundWork(2, 'waiting')
    expect(work.tasks[0]).toMatchObject({ state: 'running', status: 'unconfirmed' })
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={work} />)
    expect(html).toContain('data-status="unknown"')
    expect(html).toContain('状态未知')
    expect(html).not.toContain('已失联')
  })

  it('keeps lost wording when work is quiet and never reports an unconfirmed running task as lost', () => {
    const lostQuiet = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      quiet: true,
      tasks: [{ ...rotomWork().tasks[0]!, state: 'lost', status: 'unconfirmed' }]
    })} />)
    expect(lostQuiet).toContain('data-status="lost"')
    expect(lostQuiet).toContain('已失联')
    expect(lostQuiet).not.toContain('状态未知')
    const unconfirmed = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      phase: 'waiting',
      tasks: [{ ...rotomWork().tasks[0]!, state: 'running', status: 'unconfirmed' }]
    })} />)
    expect(unconfirmed).toContain('data-status="unknown"')
    expect(unconfirmed).toContain('状态未知')
    expect(unconfirmed).not.toContain('已失联')
  })

  it('shows a running subtask as running while tasks without state stay waiting', () => {
    const running = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({ phase: 'waiting' })} />)
    expect(running).toContain('运行中')
    expect(running).not.toContain('等待结果')
    const waiting = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      phase: 'waiting',
      tasks: [{ ...rotomWork().tasks[0]!, state: undefined }]
    })} />)
    expect(waiting).toContain('等待结果')
    expect(waiting).not.toContain('运行中')
  })

  it('uses the Pi-RPC waiting wording for Rotom background work, not the generic queue hint', () => {
    expect(backgroundWorkStatus(rotomWork({ phase: 'waiting' }))).toMatchObject({ label: '等待子 Agent', waiting: true })
    expect(backgroundWorkStatus(rotomWork({
      phase: 'waiting',
      tasks: [{ ...rotomWork().tasks[0]!, kind: 'command', state: 'running', status: undefined }]
    }))).toMatchObject({ label: '后台命令运行中', waiting: true })
  })

  it('shows confirmed model attempts with failure attribution and per-attempt usage without diagnostics or summed totals', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      tasks: [{
        ...rotomWork().tasks[0]!,
        state: 'failed',
        usageCoverage: 'complete',
        modelAttempts: [
          {
            model: 'fixture/model-a', success: false, exitCode: 1,
            error: 'raw diagnostic /private/secret/should-not-render',
            usage: { input: 1234, output: 111, cacheRead: 5, cacheWrite: 0, cost: 0.25, turns: 1 },
            usageCoverage: 'complete'
          },
          {
            model: 'fixture/model-b', success: true,
            usage: { input: 5678, output: 222, cacheRead: 0, cacheWrite: 0, cost: 0.35, turns: 2 },
            usageCoverage: 'complete'
          }
        ]
      }]
    })} />)
    expect(html).toContain('模型尝试')
    expect(html).not.toContain('指定模型')
    expect(html).toContain('第 1 次尝试')
    expect(html).toContain('fixture/model-a')
    expect(html).toContain('第 2 次尝试')
    expect(html).toContain('fixture/model-b')
    expect(html).toContain('data-attempt-success="false"')
    expect(html).toContain('data-attempt-success="true"')
    expect(html).toContain('失败')
    expect(html).toContain('退出码 1')
    expect(html).toContain('成功')
    expect(html).toContain('用量覆盖')
    expect(html).toContain('完整')
    expect(html).toContain('输入 1.2k')
    expect(html).toContain('输入 5.7k')
    expect(html).not.toContain('6.9k')
    expect(html).not.toContain('333')
    expect(html).toContain('成本 $0.25')
    expect(html).toContain('成本 $0.35')
    expect(html).not.toContain('raw diagnostic')
    expect(html).not.toContain('should-not-render')
  })

  it('shows partial and unavailable usage coverage without inventing models or zero usage', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      tasks: [{
        ...rotomWork().tasks[0]!,
        state: 'complete',
        usageCoverage: 'partial',
        modelAttempts: [
          { success: false, usage: { input: 42 }, usageCoverage: 'partial' },
          { model: 'default', success: true, usage: { input: 9 }, usageCoverage: 'unavailable' }
        ]
      }]
    })} />)
    expect(html).toContain('用量覆盖')
    expect(html).toContain('部分')
    expect(html).toContain('模型未标明')
    expect(html).not.toContain('default')
    expect(html).toContain('用量部分')
    expect(html).toContain('用量不可用')
    expect(html).toContain('输入 42')
    expect(html).not.toContain('输入 9')
    expect(html).not.toContain('输出 0')
    expect(html).not.toContain('轮次 0')
  })

  it('keeps old tasks without model attempt or usage coverage fields readable', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork()} />)
    expect(html).toContain('子 Agent · 6c5b4a')
    expect(html).not.toContain('模型尝试')
    expect(html).not.toContain('用量覆盖')
  })

  it('falls back to unknown for inherited task state names without crashing', () => {
    const html = renderToStaticMarkup(<BackgroundWorkPanel runId="run" work={rotomWork({
      tasks: [{ ...rotomWork().tasks[0]!, state: 'toString' as never }]
    })} />)
    expect(html).toContain('状态未知')
    expect(html).not.toContain('function')
  })
})
