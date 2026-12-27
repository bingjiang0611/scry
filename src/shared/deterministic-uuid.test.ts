import { expect, it } from 'vitest'
import { uuidFromSha256 } from './deterministic-uuid'

it('preserves deterministic IDs for existing ledger rows and forwarded phone intents', () => {
  expect(uuidFromSha256('run:agent-wake')).toBe('16fb753b-59af-4fd7-ab43-586fd9460610')
  expect(uuidFromSha256('scry:forwarded-intent\0target\0paired\0one')).toBe('d4e63764-1bc6-4c33-a6f0-6deb50223631')
})
