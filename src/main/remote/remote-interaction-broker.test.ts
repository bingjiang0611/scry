import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { AgentQuestionRequest } from '../../shared/runtime'
import { RemoteInteractionBroker, RemoteInteractionError } from './remote-interaction-broker'

const expectCode = (fn: () => unknown, code: string): void => {
  try { fn(); throw new Error('expected failure') }
  catch (error) { expect(error).toBeInstanceOf(RemoteInteractionError); expect((error as RemoteInteractionError).code).toBe(code) }
}

function question(runId = 'provider-run'): AgentQuestionRequest {
  return {
    runId,
    questionId: 'question-1',
    providerId: 'codex',
    questionKind: 'permission',
    source: 'provider',
    questions: [{
      question: 'Allow this operation?',
      header: 'Permission',
      options: [
        { label: 'Allow', description: 'Proceed once' },
        { label: 'Deny', description: 'Do not proceed' }
      ],
      multiSelect: false
    }]
  }
}

describe('RemoteInteractionBroker', () => {
  it('records one opening and one close for a shared question and none for an aborted request', async () => {
    const markers: string[] = []
    const broker = new RemoteInteractionBroker((_id, detail) => markers.push(JSON.parse(detail).event))
    const runId = randomUUID()
    const signal = new AbortController()
    signal.abort()
    expect((await broker.request(runId, question(), signal.signal)).behavior).toBe('cancelled')
    expect(markers).toEqual([])
    const live = new AbortController()
    const first = broker.request(runId, question(), live.signal)
    const same = broker.request(runId, question(), live.signal)
    expect(markers).toEqual(['question_opened'])
    live.abort()
    expect((await Promise.all([first, same])).map(result => result.behavior)).toEqual(['cancelled', 'cancelled'])
    expect(markers).toEqual(['question_opened', 'question_closed'])
  })

  it('does not give a different approval under the same id the first answer', async () => {
    const lifecycle = vi.fn()
    const broker = new RemoteInteractionBroker(lifecycle)
    const runId = randomUUID()
    const first = question()
    const changed = question()
    changed.questions[0].options[0].description = 'Different operation'
    const answer = broker.request(runId, first, new AbortController().signal)
    const duplicate = broker.request(runId, changed, new AbortController().signal)
    const failed = expect(duplicate).rejects.toThrow('question_payload_conflict')
    expect(broker.list(runId)).toEqual([{ ...first, runId }])
    expect(lifecycle).toHaveBeenCalledTimes(1)
    broker.answer(runId, { answerId: randomUUID(), response: {
      runId, questionId: first.questionId, behavior: 'answered', answers: { 'Allow this operation?': 'Allow' }
    } })
    await failed
    await expect(answer).resolves.toMatchObject({ behavior: 'answered' })
  })

  it('does not reuse a closed question for a different command even if the previous answer is retried', async () => {
    const lifecycle = vi.fn()
    const broker = new RemoteInteractionBroker(lifecycle)
    const runId = randomUUID()
    const first = broker.request(runId, question(), new AbortController().signal)
    const answer = { answerId: randomUUID(), response: {
      runId, questionId: 'question-1', behavior: 'answered' as const, answers: { 'Allow this operation?': 'Allow' }
    } }
    expect(broker.answer(runId, answer)).toEqual({ status: 'answered' })
    expect((await first).behavior).toBe('answered')
    const changed = question()
    changed.questions[0].options[0].description = 'Different operation'
    const reopened = broker.request(runId, changed, new AbortController().signal)
    const replay = broker.answer(runId, answer)
    await expect(reopened).rejects.toThrow('question_already_closed')
    expect(replay).toEqual({ status: 'duplicate' })
    expect(broker.list(runId)).toHaveLength(0)
    expect(lifecycle.mock.calls.map(([, detail]) => JSON.parse(detail).event))
      .toEqual(['question_opened', 'question_answered', 'question_closed'])
    const other = randomUUID()
    const unrelated = broker.request(other, changed, new AbortController().signal)
    expect(broker.list(other)).toHaveLength(1)
    broker.cancelRun(other)
    expect((await unrelated).behavior).toBe('cancelled')
  })

  it('retires a cancelled approval id before another request can reuse it in the same turn', async () => {
    const broker = new RemoteInteractionBroker(() => {})
    const runId = randomUUID()
    const signal = new AbortController()
    const pending = broker.request(runId, question(), signal.signal)
    signal.abort()
    const next = broker.request(runId, question(), new AbortController().signal)
    broker.cancelRun(runId)
    await expect(next).rejects.toThrow('question_already_closed')
    expect((await pending).behavior).toBe('cancelled')
  })

  it('routes a native question and fences duplicate answer receipts', async () => {
    const lifecycle = vi.fn()
    const broker = new RemoteInteractionBroker(lifecycle)
    const ledgerRunId = randomUUID()
    const pending = broker.request(ledgerRunId, question(), new AbortController().signal)
    expect(broker.list(ledgerRunId)).toEqual([expect.objectContaining({ runId: ledgerRunId, questionId: 'question-1' })])
    expect(lifecycle).toHaveBeenCalledWith(ledgerRunId, expect.stringContaining('question_opened'))

    const answerId = randomUUID()
    const response = {
      runId: ledgerRunId,
      questionId: 'question-1',
      behavior: 'answered' as const,
      answers: { 'Allow this operation?': 'Allow' }
    }
    expectCode(() => broker.answer(ledgerRunId, { answerId, response: { ...response, runId: randomUUID() } }),
      'invalid_question_response')
    expect(broker.list(ledgerRunId)).toHaveLength(1)
    expect(broker.answer(ledgerRunId, { answerId, response })).toEqual({ status: 'answered' })
    await expect(pending).resolves.toEqual({ ...response, runId: 'provider-run' })
    expect(broker.answer(ledgerRunId, { answerId, response })).toEqual({ status: 'duplicate' })
    expectCode(() => broker.answer(ledgerRunId, {
      answerId,
      response: { ...response, answers: { 'Allow this operation?': 'Deny' } }
    }), 'answer_payload_conflict')
    expect(lifecycle).toHaveBeenCalledWith(ledgerRunId, expect.stringContaining('question_answered'))
  })

  it('preserves multiline editor text and closes on Provider cancellation', async () => {
    const broker = new RemoteInteractionBroker(() => {})
    const runId = randomUUID()
    const controller = new AbortController()
    const request = question()
    request.questions = [{ question: 'Edit instructions', header: 'Editor', options: [], multiSelect: false, inputMode: 'multiline' }]
    const pending = broker.request(runId, request, controller.signal)
    const text = 'first line\nsecond line'
    const answerId = randomUUID()
    expect(broker.answer(runId, {
      answerId,
      response: { runId, questionId: request.questionId, behavior: 'answered', answers: { 'Edit instructions': text } }
    })).toEqual({ status: 'answered' })
    await expect(pending).resolves.toMatchObject({ answers: { 'Edit instructions': text }, runId: 'provider-run' })

    const cancelled = broker.request(runId, { ...question(), questionId: 'question-2' }, controller.signal)
    controller.abort()
    await expect(cancelled).resolves.toMatchObject({ behavior: 'cancelled', runId: 'provider-run' })
    expect(broker.list(runId)).toEqual([])
  })

  it('does not resolve an answer whose durable lifecycle append is unknown', async () => {
    const broker = new RemoteInteractionBroker((_runId, detail) => {
      if (detail.includes('question_answered')) throw new Error('receipt lost')
    })
    const runId = randomUUID()
    const controller = new AbortController()
    const pending = broker.request(runId, question(), controller.signal)
    expect(() => broker.answer(runId, {
      answerId: randomUUID(),
      response: {
        runId,
        questionId: 'question-1',
        behavior: 'answered',
        answers: { 'Allow this operation?': 'Allow' }
      }
    })).toThrow('receipt lost')
    expect(broker.list(runId)).toHaveLength(1)
    controller.abort()
    await expect(pending).resolves.toMatchObject({ behavior: 'cancelled' })
  })
})
