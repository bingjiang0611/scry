import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { CollaborationEntry } from '../../src/renderer/components/CollaborationTree'
import { AgentsSurface } from '../../src/renderer/components/AgentsSurface'
import { useSessionCollaboration } from '../../src/renderer/hooks/useSessionCollaboration'
import '../../src/renderer/styles.css'
import '../../src/renderer/codex-alignment.css'
import { SessionMessageSourceBadge } from '../../src/renderer/components/SessionMessageSourceBadge'
import { SessionMessageOutboundCard } from '../../src/renderer/components/SessionMessageOutboundCard'
import '../../src/renderer/components/session-messaging.css'
import type { SessionMessageOutboundCard as Card } from '../../src/shared/session-messaging-ui'

const mode = new URLSearchParams(location.search).get('mode') ?? 'container'
const state = window as unknown as {
  __opened: string[]; __stops: string[]; __hidden: number; __restored: number; __grantRoots: string[]
  __notify?: (sessions: string[]) => void; __invalidateOlder?: () => void; __delayDone: boolean; __removeOlder: boolean
}
state.__opened = []
state.__stops = []
state.__hidden = 0
state.__restored = 0
state.__grantRoots = []
state.__delayDone = false
state.__removeOlder = false

const CARD: Card = {
  messageId: 'sess-a:7',
  callerSessionKey: 'sess-a',
  targetSessionKey: 'sess-b',
  targetTitle: '会话 B',
  mode: 'steer',
  delivery: 'rejected',
  hop: 2,
  errorCode: 'hop_limit_exceeded',
  errorMessage: '转发次数已达上限',
  createdAt: 1_700_000_000_000
}

function CollaborationFixture() {
  const [owner, setOwner] = useState('sess-a')
  const [shown, setShown] = useState(false)
  const singleColumn = mode === 'single-column'
  const host = window as unknown as { scry: Record<string, unknown> }
  host.scry = {
    sessionMessagingSetEnabled: async () => ({ enabled: true, revokedGrants: 0, revokedCredentials: 0 }),
    onCollaborationChanged: (listener: (sessions: string[]) => void) => {
      state.__notify = listener
      return () => { if (state.__notify === listener) state.__notify = undefined }
    },
    sessionMessagingGrants: async (key: string, rootId?: string) => {
      state.__grantRoots.push(rootId ?? 'auto')
      if (mode === 'roots' && rootId === 'older' && !state.__delayDone) {
        state.__delayDone = true
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      if (mode === 'roots' && rootId === 'older' && state.__removeOlder) {
        return { sessionKey: key, enabled: true, requests: [], grants: [], pending: 0 }
      }
      const rootKey = mode === 'roots' ? (rootId === 'older' ? 'older' : 'newer') : 'root'
      const rootTask = rootKey === 'older' ? '旧协作' : '修复重复计数'
      return {
        sessionKey: key, enabled: true, requests: [], grants: [], pending: 0,
        collaboration: mode === 'empty' ? undefined : {
          rootId: rootKey, pending: state.__stops.length ? 0 : 1,
          activeRoots: mode === 'roots' ? [
            { rootId: 'newer', pending: 1, task: '新协作', sessionKeys: ['sess-a', 'sess-other'] },
            ...(state.__removeOlder ? [] : [{ rootId: 'older', pending: 2, task: '旧协作', sessionKeys: ['sess-a', 'sess-b', 'sess-c'] }])
          ] : [{ rootId: 'root', pending: state.__stops.length ? 0 : 1, task: '修复重复计数', sessionKeys: ['sess-a', 'sess-b', 'sess-c'] }],
          members: ['sess-a', 'sess-b', 'sess-c'].map((sessionKey, i) => ({
            sessionKey, parentKey: i ? 'sess-a' : null, title: [rootTask, '检查重试逻辑', '补充回归测试'][i],
            provider: ['pi', 'codex', 'claude'][i], status: i === 2 ? 'completed' : state.__stops.length && i ? 'stopping' : 'running', at: Date.now(),
            task: i === 1 ? '检查消息重复发送时是否会触发多次计费和重复执行任务' : null,
            target: i === 2 ? { kind: 'native', cwd: '/fixture', sessionId: 'native-c', externalSessionId: 'native-c' }
              : { kind: 'conversation', conversationId: sessionKey }
          }))
        }
      }
    },
    conversations: { read: async (id: string) => ({ summary: { id } }) },
    sessionMessagingStopAll: async (key: string, rootId: string) => {
      state.__stops.push(key + ':' + rootId)
      return { stopped: true }
    }
  }
  window.confirm = () => true
  state.__invalidateOlder = () => { state.__removeOlder = true; state.__notify?.(['sess-a']) }
  const controls = useSessionCollaboration({
    owner, narrow: singleColumn, showAgents: () => setShown(true),
    hidePanel: () => { state.__hidden += 1; if (singleColumn) setShown(false) },
    restoreSplit: () => { state.__restored += 1 },
    runningRunIds: new Set(),
    pickConversation: summary => { state.__opened.push(summary.id); setOwner(summary.id); return true },
    pickSession: async (_cwd, sessionId) => { state.__opened.push(sessionId); setOwner('sess-c') }
  })
  return <div style={{ width: mode === 'narrow' ? 280 : 360 }} data-owner={owner}>
    <CollaborationEntry controls={controls} />
    {shown && <AgentsSurface turns={[]} busy collaboration={controls} />}
  </div>
}

function mount(): React.JSX.Element {
  if (mode === 'narrow') document.documentElement.dataset.theme = 'light'
  if (mode === 'container' || mode === 'narrow' || mode === 'single-column' || mode === 'roots' || mode === 'empty') return <CollaborationFixture />
  if (mode === 'badge') {
    return (
      <SessionMessageSourceBadge
        source={{ callerSessionKey: 'sess-a', callerTitle: '会话 A', messageId: 'sess-a:7' }}
        onOpen={(messageId) => state.__opened.push(messageId)}
      />
    )
  }
  return (
    <div style={{ padding: 16 }}>
      <SessionMessageOutboundCard card={CARD} />
    </div>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(mount())
