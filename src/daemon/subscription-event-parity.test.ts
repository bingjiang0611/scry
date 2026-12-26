import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { ORCHESTRATION_EVENT_TYPE_LIST } from '../host-runtime/orchestration/types'

describe('remote subscription event parity', () => {
  it('keeps Swift RemoteTransport knownEvents aligned with the host orchestration event list', () => {
    const source = readFileSync(new URL('../../experiments/remote-g0/swift/Sources/RemoteTransport/TransportSubscriptionWire.swift', import.meta.url), 'utf8')
    const start = source.indexOf('static let eventTypes: Set<String> = [')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = source.indexOf(']', start)
    expect(end).toBeGreaterThan(start)
    const swiftTypes = new Set([...source.slice(start, end).matchAll(/"([a-z_.]+)"/g)].map((match) => match[1]))
    expect([...swiftTypes].sort()).toEqual([...ORCHESTRATION_EVENT_TYPE_LIST].sort())
  })
})
