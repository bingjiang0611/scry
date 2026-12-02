import { basename } from 'node:path'
import { join } from 'node:path'
import { HOME, isSameOrParentPath, normalizePath } from './text.js'
import { type RootSource } from './types.js'

export function isBroadRoot(root: RootSource): boolean {
  const raw = root.value.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  if (raw === '/' || raw === '~' || raw === '$HOME') return true

  const resolved = normalizePath(root.resolvedValue ?? root.value)
  const home = normalizePath(root.homeRoot ?? HOME)
  if (resolved === '/' || resolved === home || /^\/Users\/[^/]+$/.test(resolved) || isSensitiveRoot(resolved, home)) return true

  const workspace = root.workspaceRoot ? normalizePath(root.workspaceRoot) : undefined
  return Boolean(workspace && isSameOrParentPath(resolved, workspace))
}

function isSensitiveRoot(resolved: string, home: string): boolean {
  const homeRelative = [
    '.ssh',
    '.aws',
    '.config/gcloud',
    '.kube',
    '.gnupg',
    '.docker',
    '.git-credentials',
    '.gitconfig',
    '.claude',
    '.codex',
    'Library/Keychains',
    'Library/Application Support/Google/Chrome',
    'Library/Application Support/Chromium',
    'Library/Application Support/Firefox',
    'Library/Application Support/BraveSoftware',
    'Library/Application Support/Microsoft Edge',
    'Library/Application Support/Claude'
  ]
  if (basename(resolved) === '.git') return true
  return homeRelative.some((relative) => isSameOrParentPath(normalizePath(join(home, relative)), resolved))
}

export function hasInlineInterpreterCode(commandName: string, args: string[]): boolean {
  const base = commandName.toLowerCase()
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(base) || base === 'node' || base === 'deno') return args.some((arg) => arg === '-c' || arg === '-e' || arg === '--eval' || arg === '--print')
  if (/^(ruby|perl)$/.test(base)) return args.some((arg) => arg === '-e')
  if (base === 'php') return args.some((arg) => arg === '-r')
  return false
}

export function isRemoteInstallLaunch(commandName: string, args: string[], commandLine: string): boolean {
  const base = commandName.toLowerCase()
  if (base === 'npx' || base === 'uvx' || base === 'bunx') return true
  const subcommand = firstSubcommand(args)
  if (base === 'npm' && (subcommand === 'exec' || subcommand === 'x')) return true
  if ((base === 'pnpm' || base === 'yarn') && subcommand === 'dlx') return true
  return /\b(?:curl|wget)\b[\s\S]*\|\s*(?:\/[\w./-]+\/)?(?:sh|bash|zsh)\b/i.test(commandLine)
}

export function isWildcardHttpUrl(value: string): boolean {
  if (/^https?:\/\/(?:\*|\+|0\.0\.0\.0|\[::\]|\[0:0:0:0:0:0:0:0\]|\[::ffff:0\.0\.0\.0\]|\[::ffff:0:0\])(?::|\/|$)/i.test(value)) return true
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return (
      host === '*' ||
      host === '+' ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === '[::]' ||
      host === '0:0:0:0:0:0:0:0' ||
      host === '[0:0:0:0:0:0:0:0]' ||
      host === '::ffff:0.0.0.0' ||
      host === '[::ffff:0.0.0.0]' ||
      host === '::ffff:0:0' ||
      host === '[::ffff:0:0]' ||
      host === '0:0:0:0:0:ffff:0:0' ||
      host === '[0:0:0:0:0:ffff:0:0]'
    )
  } catch {
    return false
  }
}

export function normalizedCommandName(commandName: string): string {
  return commandName.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
}

export function firstPackageArgument(args: string[]): string | undefined {
  return args.find((arg) => !arg.startsWith('-'))
}

export function firstPackageAfterSubcommand(args: string[], subcommands: string[]): string | undefined {
  const index = firstSubcommandIndex(args)
  if (index < 0) return undefined
  if (!subcommands.includes(args[index])) return undefined
  return firstPackageArgument(args.slice(index + 1))
}

function firstSubcommand(args: string[]): string | undefined {
  const index = firstSubcommandIndex(args)
  return index < 0 ? undefined : args[index]
}

function firstSubcommandIndex(args: string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return i + 1 < args.length ? i + 1 : -1
    if (packageManagerInlineValueOption(arg)) continue
    if (packageManagerValueOption(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return i
  }
  return -1
}

function packageManagerValueOption(arg: string): boolean {
  return [
    '--prefix',
    '--cache',
    '--userconfig',
    '--registry',
    '--workspace',
    '--dir',
    '--cwd',
    '--filter',
    '--store-dir',
    '--config',
    '--global-folder',
    '-C',
    '-w',
    '-F',
    '-c'
  ].includes(arg)
}

function packageManagerInlineValueOption(arg: string): boolean {
  return (
    /^--(?:prefix|cache|userconfig|registry|workspace|workspaces|dir|cwd|filter|store-dir|config|global-folder)=/.test(arg) ||
    /^-(?:C|w|F|c).+/.test(arg)
  )
}
