import { join } from 'node:path'
import type { AgentTurnRecord } from '../turn-record.js'
import { readRecordFile, recordFiles } from './store-index.js'


export async function listRecords(dataRoot: string): Promise<AgentTurnRecord[]> {
  const files = await recordFiles(dataRoot)
  const records: AgentTurnRecord[] = []
  for (const file of files) records.push(await readRecordFile(join(dataRoot, 'records', file.name)))
  return records
}