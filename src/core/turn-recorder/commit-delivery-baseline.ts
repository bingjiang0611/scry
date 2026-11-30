import { opendir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './io.js'
import { stableHash } from './store-index.js'
import { type CommitHookState, type CommitNotificationFailure, deadLetterDirectory, publishDeadLetter, readCommitHookAck, readNotificationObject } from './commit-delivery-state.js'
import { historyPath, outcomeDirectory, outcomes, saveOutcome, saveProgress } from './commit-delivery-ledger.js'

export type DeliveryCheckpointStatus = 'absent' | 'present' | 'unreadable'

export const UNREADABLE_CHECKPOINT_REMEDIATION =
  'repair the checkpoint file with valid JSON (restore a backup or rewrite ackedThrough so it names the last delivered sequence); records committed while it is unreadable stay pending and are delivered once it is readable again'

export interface DeliveryBaseline {
  status: DeliveryCheckpointStatus
  adopted: string | null
  error?: unknown
}

export async function deliveryCheckpointStatus(dataRoot: string, fingerprint: string): Promise<DeliveryCheckpointStatus> {
  try {
    const ack = await readCommitHookAck(dataRoot, fingerprint)
    return ack.isolatedAck === null && ack.legacyAck === null ? 'absent' : 'present'
  } catch {
    return 'unreadable'
  }
}

interface PreviousLedger {
  fingerprint: string
  ackedThrough: number
}

async function mostActivePreviousLedger(dataRoot: string, fingerprint: string): Promise<PreviousLedger | null> {
  const own = `${stableHash(fingerprint)}.json`
  const directory = join(dataRoot, 'notifications', 'commit-hooks')
  let entries: AsyncIterable<{ name: string; isFile(): boolean }>
  try { entries = await opendir(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const candidates: Array<PreviousLedger & { activity: number }> = []
  for await (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === own) continue
    const raw = await readNotificationObject<CommitHookState>(join(directory, entry.name))
    if (!raw || raw.schemaVersion !== 1 || typeof raw.hookFingerprint !== 'string' ||
      !Number.isSafeInteger(raw.ackedThrough) || raw.ackedThrough < 0) continue
    if (`${stableHash(raw.hookFingerprint)}.json` !== entry.name) continue
    const { mtimeMs } = await stat(join(directory, entry.name))
    candidates.push({ fingerprint: raw.hookFingerprint, ackedThrough: raw.ackedThrough, activity: mtimeMs })
  }
  candidates.sort((a, b) => b.activity - a.activity)
  const [active] = candidates
  return active ? { fingerprint: active.fingerprint, ackedThrough: active.ackedThrough } : null
}

async function adoptLedger(dataRoot: string, previous: PreviousLedger, fingerprint: string, after: number): Promise<void> {
  for await (const outcome of outcomes(dataRoot, previous.fingerprint, after)) {
    if (outcome.status === 'delivered') {
      await saveOutcome(dataRoot, fingerprint, outcome)
      continue
    }
    if (outcome.status === 'replay' && outcome.historyKey !== undefined) {
      const history = await readNotificationObject<CommitNotificationFailure>(historyPath(dataRoot, previous.fingerprint, outcome.historyKey))
      if (history) await writeJsonAtomic(historyPath(dataRoot, fingerprint, outcome.historyKey), history)
    }
    await saveOutcome(dataRoot, fingerprint, outcome)
    if (outcome.status === 'dead') await publishDeadLetter(dataRoot, fingerprint, outcome.failure)
  }
}

const BASELINE_ADOPTION_ATTEMPTS = 3

async function discardAdoptedDelivery(dataRoot: string, fingerprint: string): Promise<void> {
  await rm(outcomeDirectory(dataRoot, fingerprint), { recursive: true, force: true })
  await rm(deadLetterDirectory(dataRoot, fingerprint), { recursive: true, force: true })
}

export async function establishDeliveryBaseline(
  dataRoot: string,
  fingerprint: string,
  sequence: number
): Promise<DeliveryBaseline> {
  const status = await deliveryCheckpointStatus(dataRoot, fingerprint)
  if (status === 'present') return { status, adopted: null }
  if (status === 'unreadable') return { status, adopted: null }
  let previous: PreviousLedger | null = null
  let error: unknown
  for (let attempt = 0; attempt < BASELINE_ADOPTION_ATTEMPTS; attempt++) {
    try {
      previous = await mostActivePreviousLedger(dataRoot, fingerprint)
      if (previous) await adoptLedger(dataRoot, previous, fingerprint, previous.ackedThrough)
      error = undefined
      break
    } catch (failure) {
      error = failure
    }
  }
  if (error) await discardAdoptedDelivery(dataRoot, fingerprint)
  const baseline = previous ? previous.ackedThrough : Math.max(0, sequence - 1)
  await saveProgress(dataRoot, { schemaVersion: 1, hookFingerprint: fingerprint, ackedThrough: baseline,
    processedThrough: baseline, queueVersion: 2 })
  return error ? { status, adopted: null, error } : { status, adopted: previous?.fingerprint ?? null }
}