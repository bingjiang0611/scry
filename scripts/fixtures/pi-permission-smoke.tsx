import { createRoot } from 'react-dom/client'
import { unavailableWorkspaceSelection } from './workspace-selection-unavailable'
import { App } from '../../src/renderer/App'
import type { AgentRunControlCatalog } from '../../src/shared/runtime'
import type { CapabilityEnvelope, ProviderContext } from '../../src/shared/provider'
import type { ConversationPage, ConversationSendRequest, ConversationSummary, ConversationTargetRequest } from '../../src/shared/conversation-api'
import type { ProjectMeta } from '../../src/preload'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/codex-alignment.css'

// Production App, isolated bridge. The catalog stays pending until native input releases it.
// No Provider is launched and no real workspace or user data is touched.
localStorage.clear()
const saved = new URLSearchParams(location.search).get('scenario') === 'saved'
localStorage.setItem('scry:run-control-preferences:v1', JSON.stringify({
  selectedAgentId: 'pi:rotom',
  controlsByProvider: saved ? { pi: { permissionMode: 'full_access' } } : {}
}))
// A first send now needs a project. Restore the same persisted workspace selection the app
// uses on reopen so the isolated fixture has a cwd without choosing a real folder.
const projectCwd = '/fixture/pi-permission'
localStorage.setItem('scry.session-selection.v1', JSON.stringify({ cwd: projectCwd, sessionId: null, providerId: 'pi' }))
const requests: ConversationSendRequest[] = []
const pending: Array<() => void> = []
const status = document.createElement('output')
status.id = 'permission-state'
let enterReceipts = 0
const update = () => { status.textContent = JSON.stringify({ requests, pending: pending.length, enterReceipts }) }
document.addEventListener('keyup', (event) => {
  if (event.key === 'Enter') { enterReceipts += 1; update() }
})
const agents = [{ id: 'pi:rotom', agentProfileId: 'pi:aaaaaaaaaaaaaaaa', name: 'Pi · Rotom', path: '/fixture/pi', bin: 'pi', health: { state: 'ready', transport: 'rpc' } }]
const projects: ProjectMeta[] = [{ cwd: projectCwd, name: 'Permission', mtime: 1, sessions: [], conversations: [] }]
const conversations = new Map<string, { summary: ConversationSummary; bindings: ConversationPage['bindings']; turns: ConversationPage['turns'] }>()
let nextConversationIndex = 0
const noopSubscribe = () => () => {}
Object.defineProperty(window, 'scry', { value: {
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false }),
  continueAfterRestart: async () => ({ ok: true }),
  releaseQueuedRun: async () => ({ ok: true }),
  setLegacyDiffPreviewDemand: async () => true,
  workspaceSelection: unavailableWorkspaceSelection,
  activeRun: async () => null, activeRuns: async () => [],
  focusRun: async () => null, setCwd: async (cwd: string | null) => cwd,
  onTrace: noopSubscribe, onTurnDone: noopSubscribe, onError: noopSubscribe,
  listProjects: async () => structuredClone(projects.map((project) => ({
    ...project,
    conversations: [...conversations.values()]
      .map((entry) => entry.summary)
      .filter((summary) => summary.cwd === project.cwd && summary.turnCount > 0 && !summary.archivedAt)
  }))),
  recentFolders: async () => [projectCwd],
  catalogHealth: async () => ({ status: 'ready', source: 'empty' }),
  detect: async () => agents, detectFast: async () => agents,
  listSkills: async () => ({ state: 'unavailable', data: null }),
  mcpSnapshot: async () => ({ state: 'unavailable', data: null }),
  usageStats: async () => null, stats: async () => null,
  conversations: {
    create: async (cwd: string): Promise<ConversationSummary> => {
      const id = `pi-conv-${++nextConversationIndex}`
      const summary: ConversationSummary = { id, cwd, title: `对话 ${id}`, revision: 0, turnCount: 0 }
      conversations.set(id, { summary, bindings: [], turns: [] })
      return structuredClone(summary)
    },
    discardEmpty: async (id: string): Promise<boolean> => {
      const entry = conversations.get(id)
      if (!entry || entry.summary.turnCount > 0 || entry.summary.revision !== 0) return false
      conversations.delete(id)
      return true
    },
    preview: async (conversationId: string, target: ConversationTargetRequest) => {
      const entry = conversations.get(conversationId)
      if (!entry) throw new Error(`Missing conversation ${conversationId}`)
      return {
        conversationId,
        revision: entry.summary.revision,
        target: { providerId: target.providerId, ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}), continuationKey: `${target.providerId}:${target.agentProfileId ?? ''}` },
        continuation: { kind: 'fresh' as const },
        missingItems: []
      }
    },
    read: async (conversationId: string): Promise<ConversationPage> => {
      const entry = conversations.get(conversationId)
      if (!entry) throw new Error(`Missing conversation ${conversationId}`)
      return structuredClone({ summary: entry.summary, bindings: entry.bindings, turns: entry.turns })
    },
    list: async (cwd: string): Promise<ConversationSummary[]> =>
      structuredClone([...conversations.values()].map((entry) => entry.summary).filter((summary) => summary.cwd === cwd && !summary.archivedAt)),
    send: async (request: ConversationSendRequest) => {
      const entry = conversations.get(request.conversationId)
      if (!entry) throw new Error(`Missing conversation ${request.conversationId}`)
      // The captured payload is the real user send after the permission catalog resolved.
      requests.push(structuredClone(request))
      const runId = `fixture-pi-run-${requests.length}`
      entry.summary.turnCount += 1
      entry.summary.revision += 1
      entry.summary.activeRunId = runId
      update()
      return { status: 'accepted' as const, runId, disposition: 'created' as const }
    }
  },
  runControls: (context: ProviderContext) => new Promise<CapabilityEnvelope<AgentRunControlCatalog>>((resolve) => {
    if (context.cwd !== projectCwd) {
      resolve({ ...context, mode: 'read', state: 'unavailable', data: null, reason: 'No project selected' })
      return
    }
    pending.push(() => resolve({ ...context, mode: 'read', state: 'ready', data: {
      models: [], permissions: [{ id: 'full_access', label: '本机完全访问', description: '以本机用户权限运行；Pi 没有内置审批模式' }]
    } }))
    update()
  }),
  start: async () => { throw new Error('Expected a managed Pi first send') }
} })
const controls = document.createElement('div')
controls.style.cssText = 'position:fixed;right:0;top:0;z-index:99999;background:white;color:black'
const release = document.createElement('button')
release.id = 'resolve-permissions'
release.textContent = 'Resolve permissions'
release.onclick = () => { pending.splice(0).forEach((resolve) => resolve()); update() }
controls.append(release, status)
document.body.append(controls)
update()
createRoot(document.getElementById('root')!).render(<App />)
