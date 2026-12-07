// Proves the hand-transcribed PATHS in Icon.tsx match the approved draft geometry.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NEXT } from './next-icons.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '../../src/renderer/components/primitives/Icon.tsx'), 'utf8')
const start = source.indexOf('const PATHS')
const body = source.slice(start, source.indexOf('\n}\n', start))

const norm = (s) => s.replace(/\s+/g, ' ').replace(/>\s+</g, '><').replace(/\s*\/>/g, '/>').trim()

const actual = {}
for (const chunk of body.split(/\n  (?=[A-Za-z][A-Za-z0-9]*: )/).slice(1)) {
  const m = chunk.match(/^([A-Za-z][A-Za-z0-9]*): ([\s\S]*)$/)
  if (!m) continue
  let [, name, jsx] = m
  jsx = jsx.trim().replace(/,$/, '').trim()
  if (jsx.startsWith('(') && jsx.endsWith(')')) jsx = jsx.slice(1, -1).trim()
  jsx = jsx.replace(/^<>/, '').replace(/<\/>$/, '').trim()
  actual[name] = norm(jsx)
}

let bad = 0
for (const name of Object.keys(NEXT)) {
  const want = norm(NEXT[name].d)
  const got = actual[name]
  if (got === undefined) { console.log(`MISSING ${name}`); bad++; continue }
  if (got !== want) { console.log(`DIFF ${name}\n  want ${want}\n  got  ${got}`); bad++ }
}
const extra = Object.keys(actual).filter((n) => !(n in NEXT))
if (extra.length) { console.log('EXTRA', extra); bad += extra.length }
console.log(bad === 0
  ? `OK: ${Object.keys(actual).length} icons match the approved draft exactly`
  : `FAILED: ${bad} mismatch(es)`)
process.exit(bad === 0 ? 0 : 1)
