import type { DesktopRemoteIntent, DesktopRemoteSubmit } from '@shared/desktop-remote'
import type { AgentInputAttachment } from '@shared/runtime'

/**
 * D1: the host owns the queue, so a message that cannot run yet is a host queue entry — this store is
 * only the outbox for messages the host has not receipted. It holds no dispatch order, no waiting for
 * a free session and no claim on the shared queue: those are the host's, and a local copy of them is
 * exactly what made the device and the Mac disagree about what was queued.
 */
export interface RemoteQueuedPrompt {
  messageId: string
  text: string
  attachments: AgentInputAttachment[]
  request: Record<string, never>
  submission: DesktopRemoteSubmit
}
interface Queue {
  connectionId: string | null
  /** Drafts still owed to the host. An acknowledged message is the host's entry, not a draft. */
  prompts: RemoteQueuedPrompt[]
  sending: boolean
  claimed?: string
  paused: boolean
  writeUnknown?: boolean
}
const EMPTY: Queue = { connectionId: null, prompts: [], sending: false, paused: false }

export class RemotePromptQueueStore {
  private queues = new Map<string, Queue>()
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  get = (key: string): Queue => this.queues.get(key) ?? EMPTY
  private set(key: string, queue: Queue): void {
    if (!queue.prompts.length && !queue.sending) this.queues.delete(key)
    else this.queues.set(key, queue)
    for (const listener of this.listeners) listener()
  }
  enqueue(key: string, connectionId: string, submission: DesktopRemoteSubmit): void {
    const queue = this.get(key)
    if (queue.prompts.length >= 32) throw new Error('队列最多保留 32 条消息，请先处理已有消息。')
    this.set(key, { ...queue, connectionId, prompts: [...queue.prompts, this.draft(submission)] })
  }
  /** D1: every held draft states the host-queue mode, so the send lands in the host's queue, not beside it. */
  private draft(submission: DesktopRemoteSubmit): RemoteQueuedPrompt {
    return {
      messageId: crypto.randomUUID(),
      text: submission.prompt,
      attachments: submission.attachments?.map(attachment => ({ ...attachment })) ?? [],
      request: {},
      submission: { ...submission, mode: 'queue' }
    }
  }
  remove(key: string, messageId: string): void {
    const queue = this.get(key)
    if (queue.claimed === messageId && (queue.sending || queue.writeUnknown)) return
    this.set(key, { ...queue, prompts: queue.prompts.filter(prompt => prompt.messageId !== messageId),
      ...(queue.claimed === messageId ? { writeUnknown: false, claimed: undefined } : {}) })
  }
  /** Explicit user acknowledgement after verifying remote history for an unknown-receipt write. */
  acknowledgeUnknown(key: string): void {
    const queue = this.get(key)
    if (!queue.writeUnknown) return
    const remaining = queue.claimed ? queue.prompts.filter(prompt => prompt.messageId !== queue.claimed) : queue.prompts
    this.set(key, {
      ...queue,
      prompts: remaining,
      sending: false,
      claimed: undefined,
      writeUnknown: false,
      paused: remaining.length > 0
    })
  }
  claim(key: string, skipMessageId?: string): RemoteQueuedPrompt | undefined {
    const queue = this.get(key)
    // No receipt gate: the host orders everything it accepts, so one unacknowledged draft must not
    // hold back the next one — that serialisation was the local queue claiming authority.
    if (queue.sending || queue.paused) return
    const target = queue.prompts.find(prompt => prompt.messageId !== skipMessageId)
    if (!target) return
    this.set(key, { ...queue, sending: true, claimed: target.messageId })
    return target
  }
  submitted(key: string, intent: DesktopRemoteIntent): void {
    const queue = this.get(key)
    // The host holds the entry now; the draft is gone. An unknown receipt keeps the store paused so no
    // later write is sent behind a message whose fate is unknown.
    this.set(key, { ...queue, prompts: queue.prompts.filter(prompt => prompt.messageId !== queue.claimed),
      sending: false, claimed: undefined, paused: intent.status === 'unknown' })
  }
  enqueueEdited(key: string, connectionId: string, messageId: string, submission: DesktopRemoteSubmit): RemoteQueuedPrompt | null {
    const queue = this.get(key)
    if (!queue.prompts.some(prompt => prompt.messageId === messageId)) return null
    const next = this.draft(submission)
    this.set(key, { ...queue, connectionId,
      prompts: [...queue.prompts.filter(prompt => prompt.messageId !== messageId), next] })
    return next
  }
  pause(key: string): void {
    const queue = this.get(key)
    if (queue.prompts.length && !queue.paused) this.set(key, { ...queue, paused: true })
  }
  pauseConnection(connectionId: string): void {
    for (const [key, queue] of this.queues) {
      if (queue.connectionId === connectionId) this.pause(key)
    }
  }
  pauseDisconnected(connectedIds: ReadonlySet<string>): void {
    for (const [key, queue] of this.queues) {
      if (queue.connectionId && !connectedIds.has(queue.connectionId)) this.pause(key)
    }
  }
  fail(key: string): void {
    const queue = this.get(key)
    this.set(key, { ...queue, sending: false, paused: true, writeUnknown: true })
  }
  resume(key: string): void {
    const queue = this.get(key)
    if (queue.writeUnknown) return
    this.set(key, { ...queue, paused: false })
  }
  clearSession(draftKey: string): void {
    for (const key of this.queues.keys()) {
      if ((JSON.parse(key) as [string, string])[0] === draftKey) this.set(key, EMPTY)
    }
  }
  migrate(from: string, to: string, externalSessionId: string): void {
    const queue = this.queues.get(from)
    if (!queue || from === to) return
    this.queues.delete(from)
    this.set(to, { ...queue, prompts: queue.prompts.map(prompt => ({ ...prompt,
      submission: { ...prompt.submission, context: { ...prompt.submission.context, externalSessionId } }
    })) })
  }
}

export function remoteQueueKey(draftKey: string, provider: string): string {
  return JSON.stringify([draftKey, provider])
}
