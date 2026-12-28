import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { RestartNoteRow } from '../../src/renderer/components/chat-view/RestartNoteRow'
import { useRestartContinue } from '../../src/renderer/hooks/useHostQueue'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'

// Real React and the production hook/row, with an isolated host bridge. Every restart answer waits
// for the check to release it, so a press can be observed while it is still in flight. No Provider,
// workspace, or user data is touched.
type NoteAnswer = { resolved: boolean; pending: boolean; canContinue?: boolean }
type PressAnswer = { ok: boolean; reason?: string }
type Waiter<T> = { sessionId: string; done: boolean; resolve: (value: T) => void }

const sessions = [
  { sessionId: 'restart-session-a', providerId: 'pi' },
  { sessionId: 'restart-session-b', providerId: 'pi' }
]

const noteCalls: string[] = []
const pressCalls: string[] = []
const noteWaiters: Waiter<NoteAnswer>[] = []
const pressWaiters: Waiter<PressAnswer>[] = []

function take<T>(waiters: Waiter<T>[], sessionId: string, value: T): void {
  const waiter = waiters.find((entry) => !entry.done && entry.sessionId === sessionId)
  if (!waiter) throw new Error(`No pending host answer for ${sessionId}`)
  waiter.done = true
  waiter.resolve(value)
}

Object.defineProperty(window, 'scry', {
  value: {
    restartNote: (request: { sessionId: string }): Promise<NoteAnswer> => {
      noteCalls.push(request.sessionId)
      return new Promise((resolve) => { noteWaiters.push({ sessionId: request.sessionId, done: false, resolve }) })
    },
    continueAfterRestart: (request: { sessionId: string }): Promise<PressAnswer> => {
      pressCalls.push(request.sessionId)
      return new Promise((resolve) => { pressWaiters.push({ sessionId: request.sessionId, done: false, resolve }) })
    }
  }
})

Object.assign(window, {
  __hostQueueRestart: {
    counts: () => ({ notes: [...noteCalls], presses: [...pressCalls] }),
    resolveNote: (sessionId: string, answer: NoteAnswer): void => take(noteWaiters, sessionId, answer),
    resolvePress: (sessionId: string, answer: PressAnswer): void => take(pressWaiters, sessionId, answer)
  }
})

function Fixture(): React.JSX.Element {
  const [active, setActive] = useState(0)
  const [refreshKey, setRefreshKey] = useState(0)
  const session = sessions[active]
  const restartContinue = useRestartContinue(session, refreshKey)
  return <>
    <button id="switch-a" type="button" onClick={() => setActive(0)}>会话 A</button>
    <button id="switch-b" type="button" onClick={() => setActive(1)}>会话 B</button>
    <button id="refresh" type="button" onClick={() => setRefreshKey((key) => key + 1)}>刷新</button>
    <output id="active-session">{session.sessionId}</output>
    <div id="restart-note"><RestartNoteRow state={restartContinue} /></div>
  </>
}

createRoot(document.getElementById('root')!).render(<Fixture />)
