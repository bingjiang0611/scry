// Extracts the shipped PATHS map from Icon.tsx into a plain JSON sheet so the redesign draft
// renders the real geometry instead of a hand-typed copy.
//
// current-icons.json is the BEFORE record: it was captured while Icon.tsx still had the old
// geometry. Re-running this now would overwrite the before side with the after side and silently
// turn the draft's comparison into a no-op, so it refuses unless --force is passed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'current-icons.json')
if (existsSync(out) && !process.argv.includes('--force')) {
  console.error(`${out} already exists and holds the pre-redesign geometry.\n` +
    'Pass --force only if you really mean to replace the before record.')
  process.exit(1)
}

const source = readFileSync(join(here, '../../src/renderer/components/primitives/Icon.tsx'), 'utf8')

const body = source.slice(source.indexOf('const PATHS'), source.indexOf('\n}\n', source.indexOf('const PATHS')))

const entries = {}
for (const chunk of body.split(/\n  (?=[A-Za-z][A-Za-z0-9]*: )/).slice(1)) {
  const match = chunk.match(/^([A-Za-z][A-Za-z0-9]*): ([\s\S]*)$/)
  if (!match) continue
  let [, name, jsx] = match
  jsx = jsx.trim()
  if (jsx.endsWith(',')) jsx = jsx.slice(0, -1).trim()
  if (jsx.startsWith('(') && jsx.endsWith(')')) jsx = jsx.slice(1, -1).trim()
  jsx = jsx.replace(/^<>/, '').replace(/<\/>$/, '').trim()
  jsx = jsx.replace(/\s*\n\s*/g, ' ')
  entries[name] = jsx
}

writeFileSync(out, JSON.stringify(entries, null, 2) + '\n')
console.log(`${Object.keys(entries).length} icons extracted`)