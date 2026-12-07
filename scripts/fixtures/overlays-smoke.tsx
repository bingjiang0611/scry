import { page } from './session-cache-smoke'
import type { ProviderContext } from '../../src/shared/provider'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { summarizeRunningLlmSessions } from '../../src/shared/llm-performance'
import { ModalFrame, requestModalClose } from '../../src/renderer/components/Modals'
import { ModalCloseButton } from '../../src/renderer/components/primitives/ModalCloseButton'
import { MODAL_COPY } from '../../src/renderer/constants/copy'
import { SessionRenameMenu, type SessionMenuTarget } from '../../src/renderer/components/SessionRename'
import { SidebarProjectMenu } from '../../src/renderer/components/SidebarProjectMenu'

// Same full App/memory bridge as the session fixture; no Provider or real data.
document.documentElement.dataset.platform = 'macos'
document.getElementById('cache-state')!.parentElement!.hidden = true
Object.assign(window.scry, {
  loadSession: async (context: ProviderContext) => page(context.externalSessionId!),
  listArchivedSessions: async () => [],
  llmPerformanceSummary: async () => summarizeRunningLlmSessions([]),
  llmPerformanceHistory: async () => ({ rows: [], invalidLines: 0, truncated: false }),
  // The app reads the host queue when a session row is selected; without it the
  // renderer throws and the sidebar rows disappear mid-check.
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false })
})
const copy = {
  openBoth: 'Open placement probes', openModal: 'Open modal probe',
  title: 'Overlay placement', nestedTitle: 'Nested overlay', nested: 'Open nested',
  busy: 'Toggle pending', input: 'Nested input',
  projectMenu: 'Open long project menu', projectName: 'scry-main-diff-integration-超长项目名称-'.repeat(6)
}
function Probes() {
  const [menu, setMenu] = useState<SessionMenuTarget | null>(null)
  const [projectMenu, setProjectMenu] = useState(false)
  const [modal, setModal] = useState(false)
  const [nested, setNested] = useState(false)
  const [busy, setBusy] = useState(false)
  const [extreme, setExtreme] = useState<SessionMenuTarget | null>(null)
  const [extremeProject, setExtremeProject] = useState<{ project: { cwd: string; name: string; mtime: number; sessions: never[] }; anchor?: HTMLElement; left?: number; top?: number } | null>(null)
  const [tall, setTall] = useState(false)
  const nestedInput = useRef<HTMLInputElement>(null)
  const projectTrigger = useRef<HTMLButtonElement>(null)
  // The extreme probes pass both placement shapes: the pre-fix build reads left/top,
  // the current build reads the trigger/anchor node. Each build uses its own props.
  const sessionTarget = (node: HTMLElement): SessionMenuTarget => {
    const rect = node.getBoundingClientRect()
    return { cwd: '/fixture/cache', session: { sessionId: 'extreme', providerId: 'claude', preview: '极端位置菜单', mtime: 1, count: 1 },
      trigger: node, anchor: node, left: rect.left, top: rect.bottom + 8 } as SessionMenuTarget
  }
  const projectTarget = (node: HTMLElement): typeof extremeProject => {
    const rect = node.getBoundingClientRect()
    return { project: { cwd: '/fixture/extreme-project', name: '极端位置项目菜单', mtime: 1, sessions: [] },
      anchor: node, left: rect.left, top: rect.bottom + 8 }
  }
  useEffect(() => {
    Object.assign(window, { overlayFixture: { busy, setBusy, hide: () => { setModal(false); setNested(false); setMenu(null); setExtreme(null); setExtremeProject(null); setTall(false) } } })
  }, [busy])
  const recordPageTime = (): void => {
    const animation = document.getAnimations().find(animation => animation.id === 'scry-structure')
    document.getElementById('overlay-probe-host')!.dataset.openTime = String(animation?.currentTime ?? -1)
  }
  return <>
    <div className="overlay-probe-actions" style={{ position: 'absolute', top: 90, left: 24, zIndex: 20, display: 'flex', gap: 4 }}>
      <button className="btn" id="probe-both" onClick={event => {
        recordPageTime()
        setMenu({ cwd: '/fixture/cache', session: { sessionId: 'placement', providerId: 'claude', preview: copy.title, mtime: 1, count: 1 },
          trigger: event.currentTarget })
        setModal(true)
      }}>{copy.openBoth}</button>
      <button className="btn" id="probe-modal" onClick={() => { recordPageTime(); setModal(true) }}>{copy.openModal}</button>
      <button className="btn" id="probe-project-menu" ref={projectTrigger} onClick={() => setProjectMenu(true)}>{copy.projectMenu}</button>
    </div>
    {/* Extreme positions: the window edges, a clipped scroller and a tall dialog. */}
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 21 }}>
      <button className="btn" id="probe-bottom" style={{ position: 'absolute', bottom: 4, left: 40, pointerEvents: 'auto' }}
        onClick={event => setExtreme(sessionTarget(event.currentTarget))}>底边菜单</button>
      <button className="btn" id="probe-right" style={{ position: 'absolute', top: 120, right: 4, pointerEvents: 'auto' }}
        onClick={event => setExtremeProject(projectTarget(event.currentTarget))}>右边菜单</button>
      <div style={{ position: 'absolute', top: 320, left: 40, width: 220, height: 70, overflow: 'hidden', pointerEvents: 'auto', background: 'var(--panel)', border: '1px solid var(--border)' }}>
        <button className="btn" id="probe-clipped" style={{ marginTop: 40 }}
          onClick={event => setExtremeProject(projectTarget(event.currentTarget))}>滚动容器内菜单</button>
      </div>
      <button className="btn" id="probe-tall" style={{ position: 'absolute', top: 420, left: 40, pointerEvents: 'auto' }}
        onClick={() => setTall(true)}>长内容弹窗</button>
    </div>
    {extreme && <SessionRenameMenu target={extreme} onRename={async () => {}} onClose={() => setExtreme(null)} />}
    {extremeProject && <SidebarProjectMenu menu={extremeProject} onClose={() => setExtremeProject(null)} onNewProjectChat={() => {}} />}
    {tall && <ModalFrame labelledBy="probe-tall-title" className="probe-tall-modal" onClose={() => setTall(false)}>
      <div className="modal-head"><h2 id="probe-tall-title">长内容弹窗</h2><ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} /></div>
      <div className="modal-body">
        {Array.from({ length: 120 }, (_, index) => <p key={index}>第 {index + 1} 行内容，用来把弹窗撑得比窗口还高。</p>)}
      </div>
      <div className="modal-foot"><button className="btn" onClick={() => requestModalClose()}>关闭</button></div>
    </ModalFrame>}
    {projectMenu && projectTrigger.current && <SidebarProjectMenu menu={{ project: { cwd: '/fixture/long-project', name: copy.projectName, mtime: 1, sessions: [] }, anchor: projectTrigger.current }}
      onClose={() => setProjectMenu(false)} onNewProjectChat={cwd => { document.getElementById('overlay-probe-host')!.dataset.newChatCwd = cwd }} />}
    {menu && <SessionRenameMenu target={menu} onRename={async () => {}} onClose={() => setMenu(null)} />}
    {modal && <ModalFrame labelledBy="probe-title" className="probe-modal" closeDisabled={busy} onClose={() => setModal(false)}>
      <div className="modal-head"><h2 id="probe-title">{copy.title}</h2><ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} /></div>
      <div className="modal-body">
        <button className="btn" id="probe-nested" onClick={() => setNested(true)}>{copy.nested}</button>
        <button className="btn" id="probe-busy" onClick={() => setBusy(value => !value)}>{copy.busy}</button>
      </div>
      {nested && <ModalFrame labelledBy="probe-nested-title" className="probe-nested-modal" initialFocusRef={nestedInput} onClose={() => setNested(false)}>
        <div className="modal-head"><h2 id="probe-nested-title">{copy.nestedTitle}</h2><ModalCloseButton aria-label={MODAL_COPY.close} onClick={() => requestModalClose()} /></div>
        <input ref={nestedInput} aria-label={copy.input} />
      </ModalFrame>}
    </ModalFrame>}
  </>
}
// Put production menu/ModalFrame consumers beneath the actual animated page.
// This host is fixture-only and doesn't participate in App layout or authority.
const host = document.createElement('div')
host.id = 'overlay-probe-host'
const probeRoot = createRoot(host)
probeRoot.render(<Probes />)
const attach = (): void => {
  const page = document.querySelector('.main-content')
  if (page && host.parentElement !== page) page.append(host)
}
const observer = new MutationObserver(attach)
observer.observe(document.getElementById('root')!, { subtree: true, childList: true })
attach()
window.addEventListener('pagehide', () => { observer.disconnect(); probeRoot.unmount() }, { once: true })
