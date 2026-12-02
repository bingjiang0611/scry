import { join } from 'node:path'
import type { AgentTurnRecord } from '../turn-record.js'
import { readRecordFile, recordFiles } from './store-index.js'

/**
 * Read-only view of the recorder's `.scry/records` directory.
 *
 * Extracted from the recorder's `store.ts` (W23 S4): the App only ever reads records for
 * display, so it keeps the read half and drops the writer, the commit-delivery ledger and
 * the archive bookkeeping. Provenance: docs/plans/remote-runtime-v2/recorder-split-provenance.md
 */
export async function listRecords(dataRoot: string): Promise<AgentTurnRecord[]> {
  const files = await recordFiles(dataRoot)
  const records: AgentTurnRecord[] = []
  for (const file of files) records.push(await readRecordFile(join(dataRoot, 'records', file.name)))
  return records
}