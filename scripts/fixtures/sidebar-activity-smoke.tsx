import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Sidebar } from '../../src/renderer/components/Sidebar'
import type { SessionMeta } from '../../src/renderer/env'
import type { SessionProviderId } from '../../src/shared/provider'
import { sessionAttentionKey } from '../../src/shared/session-attention'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/codex-alignment.css'

function Fixture() {
  const [phase, setPhase] = useState<'working' | 'attention' | 'completed' | 'unknown' | 'failed'>('working')
  const [active, setActive] = useState<{ id: string; cwd: string; providerId: SessionProviderId } | null>(null)
  const [actionCwd, setActionCwd] = useState('')
  const [unread, setUnread] = useState(false)
  const [archived, setArchived] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [bulk, setBulk] = useState(false)
  const [notice, setNotice] = useState(false)
  const [reversed, setReversed] = useState(false)
  const [longTitle, setLongTitle] = useState(false)
  const [mounted, setMounted] = useState(true)
  const now = Date.now()
  const source: SessionMeta[] = [
    { sessionId: 'layout', providerId: 'claude', preview: '修复商品列表布局', runId: 'run-layout', mtime: now, count: 1 },
    { sessionId: 'webhook', providerId: 'pi', cwd: '/fixture/storefront-worktree', preview: longTitle ? '/design-loop ios上没法看到mac2上的会话与进行中的任务状态' : 'Retry failed webhook delivery', runId: 'run-webhook', mtime: now - 60_000, count: 2, pinnedAt: pinned ? 1 : undefined, lastRunOutcome: phase === 'completed' ? 'completed' : phase === 'failed' ? 'failed' : undefined },
    { sessionId: 'tokens', providerId: 'codex', preview: '添加深色模式颜色变量', mtime: now - 300_000, count: 3, lastRunOutcome: 'completed' },
    { sessionId: 'unverified', providerId: 'qoder', preview: '未核实的历史', mtime: now - 400_000, count: 1 }
  ]
  if (reversed) source.reverse()
  const sessions = source.filter((session) => !archived || session.sessionId !== 'webhook')
  if (bulk) sessions.push(...Array.from({ length: 70 }, (_, index): SessionMeta => ({
    sessionId: `history-${index}`, providerId: 'pi', preview: `历史记录${index < 10 ? ' · 本周' : ''} ${index}`,
    mtime: 0, count: 1, lastRunOutcome: 'completed'
  })))
  useEffect(() => {
    Object.assign(window, { activityFixture: { setPhase, setBulk, setReversed, setLongTitle, setUnread, setNotice, unmount: () => setMounted(false) } })
  }, [])
  return <div className="app" style={{ gridTemplateColumns: '280px 1px 1fr' }}>
    {mounted && <Sidebar id="activity-sidebar" projects={[{ cwd: '/fixture/storefront', name: 'storefront', mtime: 3, sessions }]}
      activeCwd={active?.cwd ?? '/fixture/storefront'} activeSessionId={active?.id ?? null} activeProviderId={active?.providerId}
      runningRunIds={new Set(['run-layout', ...(['working', 'attention'].includes(phase) ? ['run-webhook'] : [])])}
      waitingQuestionRunIds={new Set(phase === 'attention' ? ['run-webhook'] : [])}
      unreadSessionKeys={new Set(unread ? [sessionAttentionKey({ providerId: 'pi', cwd: '/fixture/storefront-worktree', sessionId: 'webhook' })] : [])}
      backgroundNotices={notice ? [{ key: 'tokens', kind: 'completed', title: '添加深色模式颜色变量', projectName: 'storefront',
        attribution: 'Codex', target: { kind: 'session', cwd: '/fixture/storefront', session: source.find(session => session.sessionId === 'tokens')! } }] : []}
      onOpenBackgroundNotice={() => setActive({ cwd: '/fixture/storefront', id: 'tokens', providerId: 'codex' })}
      onDismissBackgroundNotice={() => setNotice(false)}
      onNewChat={() => setActive(null)} onPick={(cwd, id, providerId) => { setActive({ cwd, id, providerId }); if (id === 'webhook') setUnread(false) }}
      onTogglePin={(cwd) => { setActionCwd(cwd); setPinned((value) => !value) }} onArchive={(cwd) => { setActionCwd(cwd); setArchived(true) }} />}
    <div /><main style={{ padding: 40 }}><h1>会话动态</h1><p>隔离交互夹具 · 无真实 Provider</p>
      <output id="activity-selection">{active?.id ?? 'none'}</output>
      <output id="activity-selection-cwd">{active?.cwd}</output>
      <output id="activity-selection-provider">{active?.providerId}</output>
      <output id="activity-action-cwd">{actionCwd}</output>
      <output id="activity-pinned">{String(pinned)}</output>
    </main>
  </div>
}

createRoot(document.getElementById('root')!).render(<Fixture />)
