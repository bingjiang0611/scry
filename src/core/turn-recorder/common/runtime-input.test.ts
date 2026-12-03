import { describe, expect, it } from 'vitest'
import {
  decodedBase64ByteLength,
  normalizeAgentQuestionRequest,
  normalizeAgentQuestionResponse,
  normalizeAgentStartRequest
} from './runtime'

describe('runtime frontdoor mapping: attachments and questions', () => {
  it('keeps supported image attachments and drops malformed entries', () => {
    expect(
      normalizeAgentStartRequest({
        prompt: '',
        attachments: [
          { kind: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=', size: 5 },
          { kind: 'image', name: 'bad.bmp', mimeType: 'image/bmp' as never, dataBase64: 'x' },
          { kind: 'image', name: 'empty.png', mimeType: 'image/png', dataBase64: '' }
        ]
      }).attachments
    ).toEqual([{ kind: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=', size: 5 }])
  })

  it('preserves Base64 alphabet, padding and whitespace validation under byte mutations', () => {
    const reference = (value: string): number | null => {
      const compact = value.replace(/\s+/g, '')
      if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null
      return compact.length / 4 * 3 - (compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0)
    }
    for (const seed of ['QUJD', 'QUE=', 'QQ==', '====', 'A===', 'A=AA', 'Q U J D']) {
      for (let index = 0; index < seed.length; index++) {
        for (let code = 0; code < 256; code++) {
          const value = seed.slice(0, index) + String.fromCharCode(code) + seed.slice(index + 1)
          expect(decodedBase64ByteLength(value)).toBe(reference(value))
        }
      }
    }
    for (const value of ['', '\uFEFFQUJD\n', 'QU\u200bJD', 'QU\ud800JD']) {
      expect(decodedBase64ByteLength(value)).toBe(reference(value))
    }
  })

  it('accepts images beyond the former per-image, aggregate and count limits', () => {
    const tenMiB = Buffer.alloc(10 * 1024 * 1024).toString('base64')
    const overTenMiB = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64')
    const large = normalizeAgentStartRequest({
      prompt: '',
      attachments: [{ kind: 'image', name: 'large.png', mimeType: 'image/png', dataBase64: overTenMiB }]
    }).attachments
    expect(large).toHaveLength(1)
    expect(large[0].dataBase64).toBe(overTenMiB)
    expect(large[0].size).toBe(10 * 1024 * 1024 + 1)
    expect(decodedBase64ByteLength(overTenMiB.slice(0, -4) + 'AA!A')).toBeNull()
    expect(() => normalizeAgentStartRequest({
      prompt: '',
      attachments: Array.from({ length: 9 }, (_, index) => ({
        kind: 'image' as const,
        name: `${index}.png`,
        mimeType: 'image/png' as const,
        dataBase64: tenMiB
      }))
    })).not.toThrow()
  })

  it('normalizes Claude AskUserQuestion payloads without inventing answers', () => {
    const request = normalizeAgentQuestionRequest('run-1', 'tool-1', {
      questions: [
        {
          question: '选择流程？',
          header: '流程',
          multiSelect: false,
          options: [
            { label: '全量', description: '完整执行' },
            { label: '快速', description: '缩短流程', preview: 'preview' }
          ]
        }
      ]
    })

    expect(request).toEqual({
      runId: 'run-1',
      questionId: 'tool-1',
      questionKind: 'clarification',
      source: 'AskUserQuestion',
      questions: [
        {
          question: '选择流程？',
          header: '流程',
          multiSelect: false,
          options: [
            { label: '全量', description: '完整执行' },
            { label: '快速', description: '缩短流程', preview: 'preview' }
          ]
        }
      ]
    })
    expect(normalizeAgentQuestionRequest('run-1', 'tool-1', { questions: [] })).toBeNull()
  })

  it('preserves exact question and option protocol keys and rejects oversized values', () => {
    const request = normalizeAgentQuestionRequest('run-1', 'tool-1', {
      questions: [
        {
          question: ' 选择流程？ ',
          header: '流程',
          multiSelect: false,
          options: [
            { label: ' 全量 ', description: '完整执行' },
            { label: '快速', description: '缩短流程' }
          ]
        }
      ]
    })

    expect(request?.questions[0].question).toBe(' 选择流程？ ')
    expect(request?.questions[0].options[0].label).toBe(' 全量 ')
    expect(
      normalizeAgentQuestionRequest('run-1', 'tool-1', {
        questions: [
          {
            question: 'x'.repeat(2_001),
            header: '流程',
            multiSelect: false,
            options: [
              { label: '全量', description: '完整执行' },
              { label: '快速', description: '缩短流程' }
            ]
          }
        ]
      })
    ).toBeNull()
  })

  it('preserves bounded native long-option and multiline editor requests', () => {
    const options = Array.from({ length: 20 }, (_, index) => ({ label: `选项 ${index}`, description: `说明 ${index}` }))
    const request = normalizeAgentQuestionRequest('run-native', 'native-1', {
      questions: [{ question: '原生选择', header: '选择', options, multiSelect: false }]
    }, undefined, 'native', true)
    expect(request?.questions[0].options).toHaveLength(20)

    const editor = normalizeAgentQuestionRequest('run-native', 'native-editor', {
      questions: [{ question: '正文', header: '编辑器', options: [], multiSelect: false, inputMode: 'multiline', initialValue: 'Existing\nobjective' }]
    }, undefined, 'native', true)!
    expect(editor.questions[0].inputMode).toBe('multiline')
    expect(editor.questions[0].initialValue).toBe('Existing\nobjective')
    expect(normalizeAgentQuestionRequest('run-native', 'oversized-editor', {
      questions: [{ ...editor.questions[0], initialValue: 'x'.repeat(100_001) }]
    }, undefined, 'native', true)).toBeNull()
    expect(normalizeAgentQuestionResponse(editor, {
      runId: 'run-native', questionId: 'native-editor', behavior: 'answered', answers: { 正文: 'x'.repeat(50_000) }
    })).not.toBeNull()
  })

  it('preserves explicit Pi custom-answer intent without opening other closed-choice contracts', () => {
    const normalized = normalizeAgentQuestionRequest('run-native', 'select-1', {
      questions: [{ question: 'Continue?', header: 'Next', options: [{ label: 'Continue', description: 'Continue' }], multiSelect: false }]
    }, undefined, 'pi_extension_ui:select', true)!
    const request = { ...normalized, providerId: 'pi' as const }
    const response = {
      runId: request.runId, questionId: request.questionId, behavior: 'answered',
      answers: { 'Continue?': 'Continue' }, nativeCustomAnswer: true
    }
    expect(normalizeAgentQuestionResponse(request, response)).toEqual(response)
    for (const unrelated of [
      { ...request, providerId: 'claude' as const },
      { ...request, source: 'pi_extension_ui:confirm' },
      { ...request, questions: [{ ...request.questions[0], allowCustomAnswer: false }] },
      { ...request, questions: [...request.questions, { ...request.questions[0], question: 'Second?' }] }
    ]) expect(normalizeAgentQuestionResponse(unrelated, response)).toBeNull()
    expect(normalizeAgentQuestionResponse(request, { ...response, nativeCustomAnswer: false })).toBeNull()
  })

  it('validates per-question custom intent only for a Pi questionnaire', () => {
    const request = {
      ...normalizeAgentQuestionRequest('run', 'tool', { questions: [
        { header: 'First', question: 'First?', options: [{ label: 'A', description: 'Alpha' }, { label: 'B', description: 'Beta' }] },
        { header: 'Second', question: 'Second?', options: [{ label: 'C', description: 'Gamma' }, { label: 'D', description: 'Delta' }] }
      ] }, undefined, 'pi_questionnaire')!,
      providerId: 'pi' as const
    }
    const response = { runId: 'run', questionId: 'tool', behavior: 'answered', answers: { 'First?': '1', 'Second?': '2' }, nativeCustomAnswers: ['First?'] }
    expect(normalizeAgentQuestionResponse(request, response)).toEqual(response)
    for (const nativeCustomAnswers of [true, ['Missing?'], [1], ['First?', 'Second?', 'Third?']]) {
      expect(normalizeAgentQuestionResponse(request, { ...response, nativeCustomAnswers })).toBeNull()
    }
    expect(normalizeAgentQuestionResponse({ ...request, providerId: 'claude' }, response)).toBeNull()
    expect(normalizeAgentQuestionResponse({ ...request, source: 'pi_extension_ui:select' }, response)).toBeNull()
    expect(normalizeAgentQuestionResponse({ ...request, questions: request.questions.map((question) => ({ ...question, allowCustomAnswer: false })) }, response)).toBeNull()
    expect(normalizeAgentQuestionResponse(request, { ...response, answers: { 'First?': '1' } })).toBeNull()
  })

  it('accepts only complete answers for the matching run and tool call', () => {
    const request = normalizeAgentQuestionRequest('run-1', 'tool-1', {
      questions: [
        {
          question: '选择流程？',
          header: '流程',
          multiSelect: false,
          options: [
            { label: '全量', description: '完整执行' },
            { label: '快速', description: '缩短流程' }
          ]
        },
        {
          question: '启用哪些能力？',
          header: '能力',
          multiSelect: true,
          options: [
            { label: 'MCP', description: '调用 MCP' },
            { label: 'Skill', description: '调用 Skill' }
          ]
        }
      ]
    })!

    expect(
      normalizeAgentQuestionResponse(request, {
        runId: 'run-1',
        questionId: 'tool-1',
        behavior: 'answered',
        answers: { '选择流程？': '全量', '启用哪些能力？': 'MCP, Skill' }
      })
    ).toMatchObject({ behavior: 'answered', answers: { '选择流程？': '全量', '启用哪些能力？': 'MCP, Skill' } })
    expect(
      normalizeAgentQuestionResponse(request, {
        runId: 'run-1',
        questionId: 'tool-1',
        behavior: 'answered',
        answers: { '选择流程？': '全量' }
      })
    ).toBeNull()
    expect(normalizeAgentQuestionResponse(request, { runId: 'stale', questionId: 'tool-1', behavior: 'cancelled' })).toBeNull()
  })
})
