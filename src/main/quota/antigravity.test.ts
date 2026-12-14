import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readAntigravityQuota } from './antigravity'

async function probe(groups: unknown[]) {
  const home = await mkdtemp(join(tmpdir(), 'scry-agy-usage-'))
  const executable = join(home, 'agy')
  const payload = { status: 'SUCCESS', command: { name: 'usage', data: { groups } } }
  try {
    await writeFile(executable, `#!${process.execPath}
if (process.cwd() === process.env.HOME || !process.env.BROWSER) process.exit(1)
switch (process.argv.slice(2).join(' ')) {
  case 'help usage': console.log('Usage: agy usage [flags] --json'); break
  case 'usage --json': console.log(JSON.stringify(${JSON.stringify(payload)})); break
  default: process.exit(1)
}
`, { mode: 0o700 })
    return await readAntigravityQuota({
      home, executable, env: { HOME: home, PATH: process.env.PATH, BROWSER: '/usr/bin/true' }, signal: AbortSignal.timeout(3_000)
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

it('parses agy groups and independent windows, preserves zero and suppresses unset clocks', async () => {
  const result = await probe([
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00Z' },
      { window: '5h', disabled: true, remaining_fraction: 0.99 }
    ] },
    { name: 'Claude and GPT models', buckets: [
      { window: '5h', remaining_fraction: 0.625, reset_time: '1970-01-01T00:00:00Z' }
    ] }
  ])
  expect(result).toMatchObject({ status: 'partial' })
  expect(result.status !== 'unavailable' && result.windows).toEqual([
    { label: 'Gemini · 7 天', remainingPercent: 0, resetAt: Date.parse('2030-01-01T00:00:00Z') },
    { label: 'Claude / GPT · 5 小时', remainingPercent: 62.5 }
  ])
})

it('handles named model buckets with counts and does not assume a weekly window', async () => {
  const result = await probe([{ name: 'All Models', buckets: [{ name: 'Gemini Pro', remaining_count: 12 }] }])
  expect(result).toMatchObject({ status: 'available', windows: [{ label: 'Gemini Pro', remaining: 12 }] })
})

it('rejects unusable percentages and missing or malformed buckets', async () => {
  expect(await probe([null, { name: 'Gemini', buckets: [
    { window: 'weekly', remaining_fraction: 1.1 }, { window: '5h', remaining_fraction: null }
  ] }])).toMatchObject({ status: 'unavailable' })
})
