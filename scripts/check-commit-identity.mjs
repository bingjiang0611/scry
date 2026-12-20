#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { INTERNAL_DOMAIN_PATTERN } from './check-internal-domains.mjs'

const INTERNAL_DOMAIN_TEST = new RegExp(`^(?:${INTERNAL_DOMAIN_PATTERN.source})$`, 'i')

export function extractEmailFromIdent(ident) {
  const match = ident.trim().match(/<([^<>\r\n]+)>\s+\d+\s+[+-]\d{4}$/)
  return match ? match[1].trim() : null
}

export function findBlockedDomain(email) {
  const at = email.lastIndexOf('@')
  if (at < 0) return null
  const domain = email.slice(at + 1).trim().replace(/\.$/, '')
  const match = domain.match(INTERNAL_DOMAIN_TEST)
  return match ? match[0] : null
}

export function checkCommitIdentity(cwd = process.cwd(), env = process.env) {
  execFileSync('git', ['rev-parse', '--git-dir'], { cwd, env, stdio: 'ignore' })
  const violations = []
  for (const [role, variable] of [['author', 'GIT_AUTHOR_IDENT'], ['committer', 'GIT_COMMITTER_IDENT']]) {
    const ident = execFileSync('git', ['var', variable], { cwd, env, encoding: 'utf8' }).trim()
    const email = extractEmailFromIdent(ident)
    if (!email) {
      throw new Error(`Unable to parse email from ${variable}: ${ident}`)
    }
    const domain = findBlockedDomain(email)
    if (domain) violations.push({ role, email, domain })
  }
  return violations
}

function main() {
  const cwd = process.argv[2] || process.cwd()
  let violations
  try {
    violations = checkCommitIdentity(cwd)
  } catch (error) {
    console.error(`Commit identity check failed closed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  if (violations.length === 0) return
  for (const { role, email, domain } of violations) {
    console.error(`Blocked ${role} email with internal domain (${domain}): ${email}`)
  }
  console.error('Set a public or GitHub noreply email locally (`git config --local user.email ...`) or pass `git -c user.email=... commit`.')
  process.exit(1)
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main()
}
