import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentQuestionRequest } from '../../shared/runtime'
import type { ProviderRunRequest } from './types'
import { qoderCanUseTool } from './qoder-run-permissions'
import { qoderSettings } from './qoder-launch'
import { SessionPermissionRuleStore, permissionAllowEntries } from './session-permission-rules'
import { PROVIDER_SESSION_CAPABILITIES, providerKeepsSessionRules } from './session-capabilities'

/**
 * A2: a "本次会话允许" decision used to reach the Qoder CLI for the current process only. Qoder takes
 * the same `settings.permissions.allow` list Claude does, so the accepted exact rule is kept and
 * re-sent when the session is launched again. Providers with no such list declare it and the App does
 * not offer the choice there.
 */
function request(store: SessionPermissionRuleStore, resume?: string) {
  const answer = (asked: AgentQuestionRequest) => ({
    runId: asked.runId,
    questionId: asked.questionId,
    behavior: 'answered' as const,
    answers: { [asked.questions[0]!.question]: '本次会话允许' }
  })
  const requestUserInput = vi.fn(async (asked: AgentQuestionRequest) => answer(asked))
  return {
    run: {
      runId: 'run-rules',
      prompt: 'work',
      attachments: [],
      ...(resume ? { resume } : {}),
      sessionPermissionRules: store,
      requestUserInput,
      emit: vi.fn()
    } as unknown as ProviderRunRequest,
    requestUserInput
  }
}

const sessionSuggestion = {
  type: 'addRules' as const,
  rules: [{ toolName: 'mcp__tracker__read', ruleContent: 'resource:1' }],
  behavior: 'allow' as const,
  destination: 'session' as const
}

describe('A2: Qoder keeps an accepted session rule across processes', () => {
  it('records the exact rule against the live session and re-sends it on the next launch', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-a2-qoder-'))
    try {
      const store = SessionPermissionRuleStore.inUserData(userDataDir)
      const { run } = request(store, 'native-qoder-1')
      const canUseTool = qoderCanUseTool(run, (action) => action(), () => 'native-qoder-1')
      const result = await canUseTool('mcp__tracker__read', { id: '1' }, {
        signal: new AbortController().signal,
        toolUseID: 'tool-1',
        suggestions: [sessionSuggestion]
      })
      expect(result).toMatchObject({ behavior: 'allow', decisionClassification: 'user_permanent' })
      expect(store.rules('native-qoder-1')).toEqual([{ toolName: 'mcp__tracker__read', ruleContent: 'resource:1' }])

      // The next launch of the same session starts with that rule in its allow list.
      const allow = permissionAllowEntries(store.rules('native-qoder-1'))
      expect(allow).toEqual(['mcp__tracker__read(resource:1)'])
      expect(qoderSettings(allow)).toMatchObject({ permissions: { allow: ['mcp__tracker__read(resource:1)'] } })
      expect(qoderSettings()).not.toHaveProperty('permissions')
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('records nothing when the user allows only once', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-a2-qoder-once-'))
    try {
      const store = SessionPermissionRuleStore.inUserData(userDataDir)
      const { run, requestUserInput } = request(store, 'native-qoder-2')
      requestUserInput.mockImplementation(async (asked: AgentQuestionRequest) => ({
        runId: asked.runId,
        questionId: asked.questionId,
        behavior: 'answered' as const,
        answers: { [asked.questions[0]!.question]: '允许一次' }
      }))
      const canUseTool = qoderCanUseTool(run, (action) => action(), () => 'native-qoder-2')
      await canUseTool('mcp__tracker__read', { id: '2' }, {
        signal: new AbortController().signal,
        toolUseID: 'tool-2',
        suggestions: [sessionSuggestion]
      })
      expect(store.rules('native-qoder-2')).toEqual([])
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })
})

describe('A2: only Providers that can re-send the rule offer the session choice', () => {
  it('declares the capability per Provider', () => {
    expect(Object.fromEntries(Object.entries(PROVIDER_SESSION_CAPABILITIES)
      .map(([id, value]) => [id, value.sessionPermissionRules])))
      .toEqual({ claude: true, qoder: true, codex: false, opencode: false, pi: false, rotom: false, antigravity: false })
    expect(providerKeepsSessionRules('claude')).toBe(true)
    expect(providerKeepsSessionRules('codex')).toBe(false)
    expect(Object.keys(PROVIDER_SESSION_CAPABILITIES).sort()).toEqual(
      ['antigravity', 'claude', 'codex', 'opencode', 'pi', 'qoder', 'rotom'])
  })
})
