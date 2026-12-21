import { describe, expect, it, vi } from 'vitest'
import { createFixtureScryStub } from './fixture-scry-stub'

describe('fixture window.scry stub', () => {
  it('supports nested namespaces, async methods, subscriptions, and predicates', async () => {
    const scry = createFixtureScryStub()
    const conversations = scry.conversations as typeof scry
    const previewDeletion = conversations.previewDeletion as (id: string) => Promise<undefined>
    await expect(previewDeletion('chat-1')).resolves.toBeUndefined()
    const onChanged = conversations.onChanged as (listener: () => void) => () => void
    const unsubscribe = onChanged(() => {})
    expect(unsubscribe).toBeTypeOf('function')
    expect(conversations.hasPending).toBe(false)
  })

  it('keeps setup overrides at the top level and inside cached nested namespaces', async () => {
    const scry = createFixtureScryStub()
    const topLevel = vi.fn(async () => 'top')
    scry.readClipboard = topLevel
    await expect((scry.readClipboard as () => Promise<string>)()).resolves.toBe('top')

    const workspace = scry.workspace as typeof scry
    const nested = vi.fn(async () => 'nested')
    workspace.inspectStart = nested
    await expect(((scry.workspace as typeof scry).inspectStart as () => Promise<string>)()).resolves.toBe('nested')
  })
})
