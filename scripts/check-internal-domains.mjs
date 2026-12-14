#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const EXEMPT_PATHS = new Set([
  'scripts/check-internal-domains.mjs',
  'scripts/check-internal-domains.test.mjs'
])

export const INTERNAL_DOMAIN_PATTERN =
  /\b(?:[a-z0-9-]+\.)*(?:alibaba-inc\.com|aliyun-inc\.com|antfin-inc\.com|antgroup-inc\.com|alipay-inc\.com|aliway\.com|taobao\.org|alibaba\.net|dingtalk\.com|(?:corp|work|code|gitlab|aone|idealab|anpm)\.alibaba\.com)\b/gi

function isBinary(buffer) {
  const limit = Math.min(buffer.length, 8192)
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

export function listTrackedFiles(root = repoRoot) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  return output.split('\0').filter(Boolean)
}

export function scanTrackedFiles(root = repoRoot, files = listTrackedFiles(root)) {
  const violations = []
  let checked = 0
  for (const relPath of files) {
    const normalized = relPath.replaceAll('\\', '/')
    if (EXEMPT_PATHS.has(normalized)) continue
    let buffer
    try {
      buffer = readFileSync(join(root, relPath))
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    checked += 1
    if (isBinary(buffer)) continue
    const lines = buffer.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const matches = lines[i].match(INTERNAL_DOMAIN_PATTERN)
      if (!matches) continue
      for (const domain of new Set(matches.map((m) => m.toLowerCase()))) {
        violations.push({ file: normalized, line: i + 1, domain })
      }
    }
  }
  return { checked, violations }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const targetRoot = process.argv[2] ? resolve(process.argv[2]) : repoRoot
  const { checked, violations } = scanTrackedFiles(targetRoot)
  if (violations.length > 0) {
    console.error(`Internal domain check failed (${violations.length} violation(s) across ${checked} tracked files):`)
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: ${v.domain}`)
    }
    process.exit(1)
  }
  console.log(`Internal domain check OK (${checked} tracked files, 0 violations)`)
}
