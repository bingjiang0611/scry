import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readRunCursor, waitForRun } from './harness.mjs'

export async function verifyFailureAndRecords({ transport, submit, invitation, identity, deviceCertPEM, workspace }) {
  // A real adapter rejection after publishing its native session exercises the
  // production runtime rejection/recording/finally branches, not input rejection.
  const endpoint = { transport, runPort: invitation.runPort, caPEM: invitation.anchorPEM, certPEM: deviceCertPEM, keyPEM: identity.keyPEM }
  const known = await readRunCursor(endpoint)
  const failed = await submit(randomUUID(), 'remote provider failure smoke')
  const failedWatch = await waitForRun({ ...endpoint, runId: failed.runId, known, expect: 'failed' })
  assert.equal(failedWatch.row?.lifecycle, 'failed')
  const failureEvent = failedWatch.events.find(event => event.type === 'run.failed')
  assert.equal(failureEvent?.payload.reason, 'fixture_provider_failure', 'committed Provider error must not become an unknown recording failure')

  const scryEntries = readdirSync(join(workspace, '.scry'))
  for (const entry of scryEntries) {
    const info = statSync(join(workspace, '.scry', entry))
    assert.ok(info.size <= 4 * 1024 * 1024, `unbounded .scry artifact: ${entry}`)
  }
  const recordsDir = join(workspace, '.scry', 'records')
  // P10 §3: the App is no longer a recorder. It must not write canonical turns for a
  // Provider run, so this workspace has no records of its own; the workspace recorder
  // writes them from the Provider's project hooks instead.
  assert.ok(!existsSync(recordsDir), 'App wrote recorder records; the workspace recorder owns them')
  return { records: [], scryEntries }
}
