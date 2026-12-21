import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeQoderAuthAccess, qoderAuthAccessError, qoderAuthAccessHint, qoderConfigDir } from './qoder-auth-access'

const dirs: string[] = []

function fixture(present: boolean): { home: string; credential: string } {
  const home = mkdtempSync(join(tmpdir(), 'scry-qoder-auth-'))
  dirs.push(home)
  const credential = join(home, '.qoder', '.auth', 'user')
  if (present) {
    mkdirSync(join(home, '.qoder', '.auth'), { recursive: true })
    writeFileSync(credential, '{}')
  }
  return { home, credential }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('qoder auth access probe', () => {
  it('reports ok when the saved credential is readable', () => {
    const { home, credential } = fixture(true)
    expect(probeQoderAuthAccess({ homeDir: home, env: {} })).toEqual({
      status: 'ok', canOpenSystemSettings: false, credentialPath: credential
    })
  })

  it('reports missing when the user has never logged in', () => {
    const { home, credential } = fixture(false)
    expect(probeQoderAuthAccess({ homeDir: home, env: {} })).toEqual({
      status: 'missing', canOpenSystemSettings: false, credentialPath: credential
    })
  })

  it('reports denied with the macOS Settings route when the system blocks the credential', () => {
    const { home, credential } = fixture(true)
    chmodSync(credential, 0o000)
    try {
      const snapshot = probeQoderAuthAccess({ homeDir: home, env: {}, platform: 'darwin' })
      expect(snapshot).toEqual({ status: 'denied', canOpenSystemSettings: true, credentialPath: credential })
      expect(qoderAuthAccessHint(snapshot)).toContain('文件与文件夹')
      expect(qoderAuthAccessError(snapshot)).toContain('Qoder')
    } finally {
      chmodSync(credential, 0o600)
    }
  })

  it('keeps the Linux denial hint off the macOS Settings pane', () => {
    const { home, credential } = fixture(true)
    chmodSync(credential, 0o000)
    try {
      const snapshot = probeQoderAuthAccess({ homeDir: home, env: {}, platform: 'linux' })
      expect(snapshot).toEqual({ status: 'denied', canOpenSystemSettings: false, credentialPath: credential })
      expect(qoderAuthAccessHint(snapshot)).toContain('.qoder/.auth')
      expect(qoderAuthAccessHint(snapshot)).not.toContain('系统设置')
    } finally {
      chmodSync(credential, 0o600)
    }
  })

  it('honors Qoder config directory overrides and an explicit token', () => {
    const { home } = fixture(false)
    const custom = join(home, 'custom-qoder')
    mkdirSync(join(custom, '.auth'), { recursive: true })
    writeFileSync(join(custom, '.auth', 'user'), '{}')
    expect(qoderConfigDir(home, { QODER_CONFIG_DIR: custom })).toBe(custom)
    expect(probeQoderAuthAccess({ homeDir: home, env: { QODER_CONFIG_DIR: custom } }).status).toBe('ok')
    expect(probeQoderAuthAccess({ homeDir: home, env: { QODER_PERSONAL_ACCESS_TOKEN: 'token' } }))
      .toEqual({ status: 'ok', canOpenSystemSettings: false, credentialPath: join(home, '.qoder', '.auth', 'user') })
  })

  it('resolves relative Qoder config overrides against the workspace', () => {
    const { home } = fixture(false)
    const workspace = join(home, 'workspace')
    const relativeRoot = join(workspace, 'relative-qoder')
    mkdirSync(join(relativeRoot, '.auth'), { recursive: true })
    writeFileSync(join(relativeRoot, '.auth', 'user'), '{}')
    expect(qoderConfigDir(home, { QODER_CONFIG_DIR: 'relative-qoder' }, workspace)).toBe(resolve(workspace, 'relative-qoder'))
    expect(probeQoderAuthAccess({ homeDir: home, env: { QODER_CONFIG_DIR: 'relative-qoder' }, cwd: workspace }).status).toBe('ok')
    expect(qoderConfigDir(home, { QODER_CLI_HOME: 'cli-home' }, workspace)).toBe(join(workspace, 'cli-home', '.qoder'))
  })
})
