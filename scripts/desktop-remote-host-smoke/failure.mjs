import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readRunCursor, waitForRun } from './harness.mjs'

export async function verifyFailure({ transport, submit, invitation, identity, deviceCertPEM }) {
  // A real adapter rejection after publishing its native session exercises the
  // production runtime rejection/recording/finally branches, not input rejection.
  const endpoint = { transport, runPort: invitation.runPort, caPEM: invitation.anchorPEM, certPEM: deviceCertPEM, keyPEM: identity.keyPEM }
  const known = await readRunCursor(endpoint)
  const failed = await submit(randomUUID(), 'remote provider failure smoke')
  const failedWatch = await waitForRun({ ...endpoint, runId: failed.runId, known, expect: 'failed' })
  assert.equal(failedWatch.row?.lifecycle, 'failed')
  const failureEvent = failedWatch.events.find(event => event.type === 'run.failed')
  assert.equal(failureEvent?.payload.reason, 'fixture_provider_failure', 'committed Provider error must not become an unknown recording failure')
}
