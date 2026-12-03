import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  appBundleRootForExecutable,
  detectAgentsFast,
  execFileText,
  isAcceptedQoderPath,
  mergeLoginShellEnv,
  normalizeAgentVersion,
  resolveCommandOnPath,
  probeCliVersion,
  runtimeCliEnv,
  sanitizeNestedAgentEnv,
  sanitizeProviderEnv,
  selectClaudeBinCandidate,
  selectCodexBinCandidate,
  selectQoderBinCandidate
} from './claude-locate'

describe('runtime CLI discovery constraints', () => {
  const npmBin = '/Users/example/.nvm/versions/node/v22.22.1/bin/qodercli'
  const appBundleBin = '/Applications/QoderWork.app/Contents/Resources/bin/qodercli'

  it('命令的子进程忽略 TERM 时仍在硬超时内返回', async () => {
    const started = Date.now()
    const output = await execFileText('/bin/sh', ['-c', "trap '' TERM; sleep 60"], { timeout: 50 })
    expect(output).toBe('')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('版本探测超时会收敛为 unavailable，而不是让完整扫描一直等待', async () => {
    const probe = await probeCliVersion('/bin/sh', ['-c', "trap '' TERM; sleep 60"], { timeout: 50 })
    expect(probe).toMatchObject({
      health: {
        state: 'unavailable',
        transport: 'CLI version probe',
        lastError: '版本探测超时（0.05s）'
      }
    })
  })

  it('版本探测被 SIGKILL 时把已安装 CLI 标记为不可用', async () => {
    const probe = await probeCliVersion('/bin/sh', ['-c', 'kill -9 $$'])
    expect(probe).toMatchObject({
      health: {
        state: 'unavailable',
        transport: 'CLI version probe',
        lastError: '版本探测被信号 SIGKILL 终止'
      }
    })
  })

  it('版本命令成功才产生 ready health 与版本号', async () => {
    await expect(probeCliVersion('/bin/sh', ['-c', 'printf "Claude Code 2.1.226\\n"'])).resolves.toMatchObject({
      version: '2.1.226',
      health: { state: 'ready', transport: 'CLI version probe' }
    })
  })

  it('允许慢启动的 wrapper 使用更长超时与专用环境', async () => {
    await expect(probeCliVersion(
      '/bin/sh',
      ['-c', 'sleep 0.05; printf "$PI_TEST_VERSION\\n"'],
      { env: { PATH: '/usr/bin:/bin', PI_TEST_VERSION: '0.84.2' }, timeout: 500 }
    )).resolves.toMatchObject({
      version: '0.84.2',
      health: { state: 'ready' }
    })
  })

  it('只从登录 shell 补齐运行和 Provider 变量，不导入无关 secret', () => {
    expect(mergeLoginShellEnv(
      { HOME: '/Users/example', DATABASE_URL: 'inherited-value' },
      {
        PATH: '/shell/bin:/usr/bin',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        HTTPS_PROXY: 'http://proxy.example.test',
        NODE_USE_ENV_PROXY: '0',
        OPENAI_API_KEY: 'provider-key',
        AWS_PROFILE: 'bedrock-profile',
        DATABASE_URL: 'must-not-import',
        GITHUB_TOKEN: 'must-not-import',
        NPM_TOKEN: 'must-not-import',
        CLAUDE_CODE_ENTRYPOINT: 'nested-session'
      }
    )).toEqual({
      HOME: '/Users/example',
      DATABASE_URL: 'inherited-value',
      PATH: '/shell/bin:/usr/bin',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      HTTPS_PROXY: 'http://proxy.example.test',
      NODE_USE_ENV_PROXY: '0',
      OPENAI_API_KEY: 'provider-key',
      AWS_PROFILE: 'bedrock-profile'
    })
  })

  it('保留 launcher 显式 CODEX_HOME，仅在 Finder 环境缺失时从登录 shell 补齐', () => {
    expect(mergeLoginShellEnv(
      { HOME: '/Users/example', CODEX_HOME: '/tmp/formal-codex-home' },
      { PATH: '/shell/bin:/usr/bin', CODEX_HOME: '/Users/example/.codex' }
    )).toMatchObject({
      PATH: '/shell/bin:/usr/bin',
      CODEX_HOME: '/tmp/formal-codex-home'
    })

    expect(mergeLoginShellEnv(
      { HOME: '/Users/example' },
      { CODEX_HOME: '/Users/example/.codex' }
    ).CODEX_HOME).toBe('/Users/example/.codex')
  })

  it('normalizes CLI version banners without exposing product-name noise', () => {
    expect(normalizeAgentVersion('2.1.150 (Claude Code)')).toBe('2.1.150')
    expect(normalizeAgentVersion('codex-cli 0.142.5')).toBe('0.142.5')
    expect(normalizeAgentVersion('1.17.18\n')).toBe('1.17.18')
    expect(normalizeAgentVersion('')).toBeUndefined()
  })

  it('identifies the app bundle that owns an embedded CLI executable', () => {
    expect(appBundleRootForExecutable('/Applications/ChatGPT.app/Contents/Resources/codex')).toBe('/Applications/ChatGPT.app')
    expect(appBundleRootForExecutable('/usr/local/bin/codex')).toBeUndefined()
  })

  it('accepts qodercli from either npm or an application bundle', () => {
    expect(isAcceptedQoderPath(npmBin)).toBe(true)
    expect(isAcceptedQoderPath(appBundleBin)).toBe(true)
  })

  it('prefers an explicit compatible qodercli and lets the SDK validate its wire protocol', () => {
    expect(
      selectQoderBinCandidate({
        configured: appBundleBin,
        onPath: appBundleBin
      })
    ).toBe(appBundleBin)
    expect(selectQoderBinCandidate({ configured: appBundleBin, onPath: appBundleBin })).toBe(appBundleBin)
    expect(selectQoderBinCandidate({})).toBeUndefined()
  })

  it('prefers an explicit Claude path, then the native installer, before a PATH copy', () => {
    expect(
      selectClaudeBinCandidate({
        configured: '/custom/claude',
        configuredExists: true,
        native: '/Users/example/.local/bin/claude',
        nativeExists: true,
        onPath: '/Users/example/.nvm/bin/claude'
      })
    ).toBe('/custom/claude')
    expect(
      selectClaudeBinCandidate({
        native: '/Users/example/.local/bin/claude',
        nativeExists: true,
        onPath: '/Users/example/.nvm/bin/claude'
      })
    ).toBe('/Users/example/.local/bin/claude')
  })

  it('falls back to the Codex executable embedded in ChatGPT when it is absent from PATH', () => {
    expect(
      selectCodexBinCandidate({
        configured: '/custom/codex',
        configuredExists: true,
        onPath: '/usr/local/bin/codex',
        appBin: '/Applications/ChatGPT.app/Contents/Resources/codex',
        appBinExists: true
      })
    ).toBe('/custom/codex')
    expect(
      selectCodexBinCandidate({
        onPath: '/usr/local/bin/codex',
        appBin: '/Applications/ChatGPT.app/Contents/Resources/codex',
        appBinExists: true
      })
    ).toBe('/usr/local/bin/codex')
    expect(
      selectCodexBinCandidate({
        appBin: '/Applications/ChatGPT.app/Contents/Resources/codex',
        appBinExists: true
      })
    ).toBe('/Applications/ChatGPT.app/Contents/Resources/codex')
  })

  it('marks configured CLIs as detected without waiting for version subprocesses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-fast-detect-'))
    const previous = {
      PATH: process.env.PATH,
      SCRY_CLAUDE_PATH: process.env.SCRY_CLAUDE_PATH,
      SCRY_CODEX_PATH: process.env.SCRY_CODEX_PATH,
      SCRY_QODERCLI_PATH: process.env.SCRY_QODERCLI_PATH,
      SCRY_OPENCODE_PATH: process.env.SCRY_OPENCODE_PATH
    }
    try {
      const configured = Object.fromEntries(
        ['claude', 'codex', 'qodercli', 'opencode', 'rotom'].map((name) => {
          const path = join(dir, name)
          writeFileSync(path, '')
          return [name, path]
        })
      )
      chmodSync(configured.rotom, 0o755)
      process.env.PATH = dir
      process.env.SCRY_CLAUDE_PATH = configured.claude
      process.env.SCRY_CODEX_PATH = configured.codex
      process.env.SCRY_QODERCLI_PATH = configured.qodercli
      process.env.SCRY_OPENCODE_PATH = configured.opencode

      expect(detectAgentsFast()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'claude', path: configured.claude }),
          expect.objectContaining({ id: 'codex', path: configured.codex }),
          expect.objectContaining({ id: 'qoder', name: 'Qoder', path: configured.qodercli }),
          expect.objectContaining({ id: 'opencode', path: configured.opencode }),
          expect.objectContaining({ id: 'pi:rotom', name: 'Pi · Rotom', path: configured.rotom })
        ])
      )
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds Pi launchers from the login-shell PATH when Finder PATH is minimal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scry-pi-shell-detect-'))
    const shell = join(dir, 'login-shell')
    const rotom = join(dir, 'rotom')
    const previousPath = process.env.PATH
    const previousShell = process.env.SHELL
    try {
      writeFileSync(shell, `#!/bin/sh\nprintf '%s\\n' '__AS_ENV_S__' 'PATH=${dir}' '__AS_ENV_E__'\n`)
      writeFileSync(rotom, '#!/bin/sh\nexit 0\n')
      chmodSync(shell, 0o755)
      chmodSync(rotom, 0o755)
      process.env.PATH = '/usr/bin:/bin'
      process.env.SHELL = shell

      vi.resetModules()
      const isolated = await import('./claude-locate')
      await isolated.warmShellEnv()

      expect(isolated.detectAgentsFast()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'pi:rotom', path: rotom })
      ]))
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (previousShell === undefined) delete process.env.SHELL
      else process.env.SHELL = previousShell
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves Windows npm command shims through PATHEXT', () => {
    expect(resolveCommandOnPath('scry', 'C:\\Tools;C:\\Node', {
      platform: 'win32',
      pathExt: '.EXE;.CMD',
      isRunnable: (path) => path === 'C:\\Node\\scry.CMD'
    })).toBe('C:\\Node\\scry.CMD')
  })

  it('strips outer Codex/Claude harness env from runtime CLI children without deleting user config/auth env', () => {
    const env = runtimeCliEnv({
      PATH: '/usr/bin:/bin',
      CODEX_CI: '1',
      CODEX_THREAD_ID: 'thread-1',
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
      CLAUDECODE: '1',
      AI_AGENT: '1',
      SCRY_CODEX_SOURCE_HOME: '/must-not-leak',
      CODEX_HOME: '/tmp/codex-home',
      OPENAI_API_KEY: 'sk-test',
      QODER_TOKEN: 'qoder-token'
    })
    expect(env).not.toHaveProperty('CODEX_CI')
    expect(env).not.toHaveProperty('CODEX_THREAD_ID')
    expect(env).not.toHaveProperty('CODEX_INTERNAL_ORIGINATOR_OVERRIDE')
    expect(env).not.toHaveProperty('CLAUDE_CODE_MAX_OUTPUT_TOKENS')
    expect(env).not.toHaveProperty('CLAUDECODE')
    expect(env).not.toHaveProperty('AI_AGENT')
    expect(env).not.toHaveProperty('SCRY_CODEX_SOURCE_HOME')
    expect(env).toMatchObject({
      CODEX_HOME: '/tmp/codex-home',
      OPENAI_API_KEY: 'sk-test',
      QODER_TOKEN: 'qoder-token'
    })
  })

  it('sanitizes explicit env objects the same way shellEnv/runtimeCliEnv do', () => {
    expect(
      sanitizeNestedAgentEnv({
        CODEX_INTERNAL_TRACE: '1',
        CODEX_HOME: '/keep',
        SHELL: '/bin/zsh'
      })
    ).toEqual({
      CODEX_HOME: '/keep',
      SHELL: '/bin/zsh'
    })
  })

  it('isolates provider and cloud credentials unless explicitly allowed', () => {
    const input = {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'anthropic',
      OPENAI_API_KEY: 'openai',
      AWS_SECRET_ACCESS_KEY: 'aws',
      SCRY_PROVIDER_ENV_ALLOW: [
        'claude:AWS_SECRET_ACCESS_KEY',
        'codex:AWS_SECRET_ACCESS_KEY',
        'pi:AWS_SECRET_ACCESS_KEY',
        'opencode:AWS_SECRET_ACCESS_KEY'
      ].join(',')
    }
    expect(sanitizeProviderEnv(input, 'claude')).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'anthropic',
      AWS_SECRET_ACCESS_KEY: 'aws',
      SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    expect(sanitizeProviderEnv(input, 'codex')).toEqual({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'openai',
      AWS_SECRET_ACCESS_KEY: 'aws',
      SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    expect(sanitizeProviderEnv(input, 'pi')).toEqual({
      PATH: '/usr/bin', AWS_SECRET_ACCESS_KEY: 'aws', SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    expect(sanitizeProviderEnv(input, 'opencode')).toEqual({
      PATH: '/usr/bin', AWS_SECRET_ACCESS_KEY: 'aws', SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    expect(sanitizeProviderEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'secret',
      SCRY_PROVIDER_ENV_ALLOW: 'pi:OPENAI_API_KEY'
    }, 'claude')).toEqual({ PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'scry-app' })
  })

  it('marks only Provider children with the fixed launch-origin client', () => {
    // P10 §9: the value is fixed and carries no session, run, user or machine identity.
    expect(sanitizeProviderEnv({ PATH: '/usr/bin' }, 'qoder')).toEqual({
      PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    // A caller without a Provider identity is not a Provider launch: nothing is added, and a
    // value inherited from the shell is not passed through as if Scry had chosen it.
    expect(sanitizeProviderEnv({ PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'inherited' })).toEqual({
      PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'inherited'
    })
  })

  it('drops a stale managed-turn marker inherited from the shell', () => {
    // S5 removed managed turns from the App. The marker must not survive into a Provider child,
    // or the recorder's project hook would take the removed managed branch.
    expect(sanitizeProviderEnv({
      PATH: '/usr/bin',
      SCRY_RECORDER_MANAGED: '1',
      SCRY_MANAGED_RUN_ID: 'run-1',
      SCRY_MANAGED_PROMPT_HASH: 'hash-1'
    }, 'claude')).toEqual({ PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'scry-app' })
  })

  it('drops SCRY_CLI_PATH only when it points inside an App bundle', () => {
    // P10 §3.4: an old App shipped the recorder CLI at `<bundle>/Contents/Resources/bin/scry`.
    // That wrapper is gone, so keeping the path would make the hook skip recording.
    for (const bundled of [
      '/Applications/Scry.app/Contents/Resources/bin/scry',
      '/Applications/Scry 2.0.app/Contents/Resources/bin/scry',
      '/opt/Scry/resources/bin/scry',
      '  /Applications/Scry.app/Contents/Resources/bin/scry  '
    ]) {
      expect(sanitizeProviderEnv({ PATH: '/usr/bin', SCRY_CLI_PATH: bundled }, 'claude'))
        .toEqual({ PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'scry-app' })
    }
    // A CLI the user installed and pointed at is the same one a terminal session uses; the App
    // must not make CodeLens fall back to the recorder's built-in path.
    for (const chosen of [
      '/Users/me/.local/bin/scry',
      '/opt/homebrew/bin/scry',
      '/usr/local/lib/node_modules/scry-turn-recorder/bin/scry.js'
    ]) {
      expect(sanitizeProviderEnv({ PATH: '/usr/bin', SCRY_CLI_PATH: chosen }, 'claude'))
        .toEqual({ PATH: '/usr/bin', SCRY_CLI_PATH: chosen, SCRY_LAUNCH_CLIENT: 'scry-app' })
    }
    // Nothing is invented when the shell does not set it.
    expect(sanitizeProviderEnv({ PATH: '/usr/bin' }, 'claude')).toEqual({
      PATH: '/usr/bin', SCRY_LAUNCH_CLIENT: 'scry-app'
    })
    expect(Object.hasOwn(sanitizeProviderEnv({}, 'claude'), 'SCRY_CLI_PATH')).toBe(false)
  })

  it('keeps billing-only admin credentials out of provider children', () => {
    expect(sanitizeProviderEnv({
      PATH: '/usr/bin:/bin',
      OPENAI_ADMIN_API_KEY: 'openai-admin',
      ANTHROPIC_ADMIN_API_KEY: 'anthropic-admin',
      QODER_ADMIN_API_KEY: 'qoder-admin',
      QODER_ORGANIZATION_ID: 'org-1',
      QODER_MEMBER_ID: 'member-1',
      SCRY_RECORDER_COMMIT_HOOK: '/tmp/untrusted-hook',
      SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'untrusted',
      OPENAI_API_KEY: 'provider-key',
      ANTHROPIC_API_KEY: 'provider-key-2'
    })).toEqual({
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'provider-key',
      ANTHROPIC_API_KEY: 'provider-key-2'
    })
  })
})
