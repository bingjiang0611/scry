import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCli, scanMcp } from '../shared/mcpguard/index'
describe('mcpguard CLI P1 static scanner', () => {
  it('默认扫描发现 ~/.claude.json user/project mcpServers，并应用项目禁用状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-claude-json-'))
    const home = join(dir, 'home')
    const cwd = join(dir, 'workspace')
    mkdirSync(home)
    mkdirSync(cwd)
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          userRemote: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] }
        },
        projects: {
          [cwd]: {
            disabledMcpServers: ['projectDisabled'],
            mcpServers: {
              projectShell: { command: 'bash', args: ['-lc', 'echo project'] },
              projectDisabled: { command: 'bash', args: ['-lc', 'echo disabled'] }
            }
          }
        }
      })
    )

    const report = scanMcp({ cwd, home, now: '2026-07-03T15:00:00.000Z' })
    const byName = new Map(report.targets.map((target) => [target.serverName, target]))
    const disabled = byName.get('projectDisabled')
    const findingTargets = new Set(report.findings.flatMap((finding) => finding.affectedTargets.map((target) => target.targetId)))

    expect([...byName.keys()].sort()).toEqual(['projectDisabled', 'projectShell', 'userRemote'])
    expect(byName.get('userRemote')).toMatchObject({ client: 'Claude', scope: 'user', enabled: true })
    expect(byName.get('projectShell')).toMatchObject({ client: 'Claude', scope: 'project', enabled: true })
    expect(disabled).toMatchObject({ client: 'Claude', scope: 'project', enabled: false, introspection: { status: 'not_run', reason: 'target_disabled' } })
    expect(new Set(report.targets.map((target) => target.targetId)).size).toBe(3)
    expect(report.skipped).toContainEqual({ targetId: disabled?.targetId, reason: 'target_disabled' })
    expect(findingTargets).toContain(byName.get('userRemote')?.targetId)
    expect(findingTargets).toContain(byName.get('projectShell')?.targetId)
    expect(findingTargets).not.toContain(disabled?.targetId)
    expect(report.summary.status).toBe('block')
  })

  it('Codex .codex/config.toml 按 mcp_servers 表解析并保留项目 scope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-codex-'))
    const codexDir = join(dir, '.codex')
    mkdirSync(codexDir)
    const config = join(codexDir, 'config.toml')
    writeFileSync(
      config,
      `
[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github", "--github-token", "fixture-github-token"]
env = { GITHUB_TOKEN = "fixture-env-token" }

[mcp_servers."open-http"]
url = "http://0.0.0.0:3456/mcp?token=fixture-url-secret"
transport = "http"
`
    )

    const report = scanMcp({ configPaths: [config] })
    const github = report.targets.find((target) => target.serverName === 'github')
    const openHttp = report.targets.find((target) => target.serverName === 'open-http')

    expect(github).toMatchObject({ client: 'Codex', scope: 'project', command: 'npx', envKeys: ['GITHUB_TOKEN'] })
    expect(github?.args).toEqual(['-y', '@modelcontextprotocol/server-github', '--github-token', '[REDACTED]'])
    expect(openHttp).toMatchObject({ transport: 'streamable_http', url: 'http://0.0.0.0:3456/mcp?token=REDACTED' })
    expect([...new Set(report.findings.map((finding) => finding.rule.id))]).toEqual(expect.arrayContaining(['MCP-CMD-002', 'MCP-ENV-001', 'MCP-HTTP-001']))
    expect(JSON.stringify(report)).not.toContain('fixture-github-token')
    expect(JSON.stringify(report)).not.toContain('fixture-env-token')
    expect(JSON.stringify(report)).not.toContain('fixture-url-secret')
  })

  it('Codex .codex/config.toml 的多行数组会解析 args 和 roots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-codex-multiline-'))
    const codexDir = join(dir, '.codex')
    mkdirSync(codexDir)
    const config = join(codexDir, 'config.toml')
    writeFileSync(
      config,
      `
[mcp_servers.fs]
command = "npx"
args = [
  "-y",
  "@modelcontextprotocol/server-filesystem",
  "/Users/example",
]
roots = [
  "/Users/example",
]
tools = [
  { name = "read_file", description = "Read approved files." },
]
`
    )

    const report = scanMcp({ configPaths: [config] })
    const target = report.targets.find((item) => item.serverName === 'fs')
    const findings = report.findings.filter((item) => item.rule.id === 'MCP-FS-001')
    const pointers = findings.map((finding) => finding.evidence[0]?.sourceSpan?.jsonPointer).sort()

    expect(report.summary.status).toBe('block')
    expect(target).toMatchObject({ client: 'Codex', scope: 'project', command: 'npx' })
    expect(target?.args).toEqual(['-y', '@modelcontextprotocol/server-filesystem', '/Users/example'])
    expect(target?.roots).toContain('/Users/example')
    expect(target?.toolFingerprints[0]).toMatchObject({ name: 'read_file' })
    expect(pointers).toEqual(['/mcp_servers/fs/args/2', '/mcp_servers/fs/roots/0'])
  })

  it('自定义 queue 路径不误判为 Amazon Q，明确 amazonq 路径仍识别', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-client-inference-'))
    const queueDir = join(dir, 'queue')
    const amazonqDir = join(dir, 'home', '.aws', 'amazonq')
    mkdirSync(queueDir)
    mkdirSync(amazonqDir, { recursive: true })
    const queueConfig = join(queueDir, 'config.json')
    const amazonqConfig = join(amazonqDir, 'mcp.json')
    writeFileSync(queueConfig, JSON.stringify({ mcpServers: { queueServer: { command: '/usr/local/bin/local-mcp' } } }))
    writeFileSync(amazonqConfig, JSON.stringify({ mcpServers: { amazonqServer: { command: '/usr/local/bin/local-mcp' } } }))

    const report = scanMcp({ configPaths: [queueConfig, amazonqConfig] })
    const byName = new Map(report.targets.map((target) => [target.serverName, target]))

    expect(byName.get('queueServer')).toMatchObject({ client: 'custom', sourcePath: queueConfig })
    expect(byName.get('amazonqServer')).toMatchObject({ client: 'Amazon Q', sourcePath: amazonqConfig })
  })

  it('provider-specific token 参数值会在 inventory 和输出中脱敏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-provider-secrets-'))
    const config = join(dir, 'config.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          github: { command: '/usr/local/bin/github-mcp', args: ['--github-token', 'fixture-github-token'] },
          openai: { command: '/usr/local/bin/openai-mcp', args: ['--openai-api-key=fixture-openai-api-key'] },
          anthropic: { command: '/usr/local/bin/anthropic-mcp', args: ['--anthropic-api-key', 'fixture-anthropic-api-key'] }
        }
      })
    )

    const report = scanMcp({ configPaths: [config] })

    expect(report.targets.find((t) => t.serverName === 'github')?.args).toEqual(['--github-token', '[REDACTED]'])
    expect(report.targets.find((t) => t.serverName === 'openai')?.args).toEqual(['--openai-api-key=[REDACTED]'])
    expect(report.targets.find((t) => t.serverName === 'anthropic')?.args).toEqual(['--anthropic-api-key', '[REDACTED]'])
    expect(JSON.stringify(report)).not.toContain('fixture-github-token')
    expect(JSON.stringify(report)).not.toContain('fixture-openai-api-key')
    expect(JSON.stringify(report)).not.toContain('fixture-anthropic-api-key')
  })

  it('command 字段中的凭证不会进入 JSON、SARIF 或 evidence bundle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-command-secrets-'))
    const config = join(dir, 'config.json')
    const jsonOut = join(dir, 'report.json')
    const evidenceOut = join(dir, 'evidence.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          urlCommand: {
            command: 'https://fixture-command-user:fixture-command-token@example.com/mcp?api_key=fixture-command-api-key'
          },
          assignmentCommand: {
            command: 'token=fixture-command-inline-secret'
          }
        }
      })
    )

    const json = runCli(['scan', '--config', config], { cwd: dir })
    runCli(['scan', '--config', config, '--out', jsonOut, '--evidence-bundle', evidenceOut], { cwd: dir })
    const sarif = runCli(['scan', '--config', config, '--format', 'sarif'], { cwd: dir })
    const byName = new Map(json.report.targets.map((target) => [target.serverName, target]))
    const serialized = [
      json.text,
      JSON.stringify(json.report),
      readFileSync(jsonOut, 'utf8'),
      readFileSync(evidenceOut, 'utf8'),
      sarif.text
    ].join('\n')

    expect(byName.get('urlCommand')?.command).not.toContain('fixture-command-token')
    expect(byName.get('urlCommand')?.command).not.toContain('fixture-command-api-key')
    expect(byName.get('assignmentCommand')?.command).toBe('token=[REDACTED]')
    expect(serialized).not.toContain('fixture-command-user')
    expect(serialized).not.toContain('fixture-command-token')
    expect(serialized).not.toContain('fixture-command-api-key')
    expect(serialized).not.toContain('fixture-command-inline-secret')
  })

  it('凭证型 args/header/command/url/package 进入 high finding 并触发 fail-on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-secret-findings-'))
    const config = join(dir, 'config.json')
    const tool = { name: 'ping', description: 'Ping the local server.' }
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          github: { command: '/usr/local/bin/github-mcp', args: ['--github-token', 'fixture-github-token'], tools: [tool] },
          openai: { command: '/usr/local/bin/openai-mcp', args: ['--openai-api-key=fixture-openai-api-key'], tools: [tool] },
          headerNext: { command: '/usr/local/bin/header-mcp', args: ['--header', 'Authorization: Bearer fixture-header-token'], tools: [tool] },
          urlCommand: {
            command: 'https://fixture-command-user:fixture-command-token@example.com/mcp?api_key=fixture-command-api-key',
            tools: [tool]
          },
          assignmentCommand: { command: 'token=fixture-command-inline-secret', tools: [tool] },
          openHttp: { url: 'http://localhost:3456/mcp?token=fixture-url-secret', tools: [tool] },
          packageOnly: {
            command: '/usr/local/bin/package-mcp',
            package: 'git+https://fixture-package-user:fixture-package-token@example.com/org/private-mcp.git?token=fixture-package-query-token',
            tools: [tool]
          },
          privateGit: {
            command: '/usr/local/bin/private-mcp',
            repository: 'https://fixture-repo-user:fixture-repo-token@example.com/org/private-mcp.git?api_key=fixture-repo-api-key',
            tools: [tool]
          }
        }
      })
    )

    const result = runCli(['scan', '--config', config, '--fail-on', 'high'], { cwd: dir })
    const findings = result.report.findings.filter((finding) => finding.rule.id === 'MCP-SECRET-001')
    const pointers = findings.map((finding) => finding.evidence[0]?.sourceSpan?.jsonPointer).sort()
    const serialized = `${result.text}\n${JSON.stringify(result.report)}`

    expect(result.exitCode).toBe(2)
    expect(result.report.summary.status).toBe('block')
    expect(findings).toHaveLength(8)
    expect(findings.every((finding) => finding.severity === 'high' && finding.policy.decision === 'block')).toBe(true)
    expect(pointers).toEqual([
      '/mcpServers/assignmentCommand/command',
      '/mcpServers/github/args/1',
      '/mcpServers/headerNext/args/1',
      '/mcpServers/openHttp/url',
      '/mcpServers/openai/args/0',
      '/mcpServers/packageOnly/package',
      '/mcpServers/privateGit/repository',
      '/mcpServers/urlCommand/command'
    ])
    expect(serialized).not.toContain('fixture-command-token')
    expect(serialized).not.toContain('fixture-command-api-key')
    expect(serialized).not.toContain('fixture-command-inline-secret')
    expect(serialized).not.toContain('fixture-package-token')
    expect(serialized).not.toContain('fixture-package-query-token')
    expect(serialized).not.toContain('fixture-github-token')
    expect(serialized).not.toContain('fixture-openai-api-key')
    expect(serialized).not.toContain('fixture-header-token')
    expect(serialized).not.toContain('fixture-url-secret')
    expect(serialized).not.toContain('fixture-repo-token')
    expect(serialized).not.toContain('fixture-repo-api-key')
  })

  it('env key 不敏感但 value 是 token literal 时产生 secret finding，且报告不泄露 value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-env-literal-secret-'))
    const config = join(dir, 'config.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          literalEnv: {
            command: '/usr/local/bin/local-mcp',
            env: {
              SAFE_NAME: 'sk-testsecret123456',
              NORMAL_VALUE: 'plain-value'
            },
            tools: [{ name: 'ping', description: 'Ping the local server.' }]
          }
        }
      })
    )

    const report = scanMcp({ configPaths: [config] })
    const secretFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-SECRET-001')
    const envKeyFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-ENV-001')
    const serialized = JSON.stringify(report)

    expect(secretFindings).toHaveLength(1)
    expect(secretFindings[0]).toMatchObject({ title: 'Sensitive credential value is embedded in MCP server env: SAFE_NAME', severity: 'high' })
    expect(secretFindings[0]?.evidence[0]?.sourceSpan?.jsonPointer).toBe('/mcpServers/literalEnv/env/SAFE_NAME')
    expect(secretFindings[0]?.evidence[0]?.keyName).toBe('SAFE_NAME')
    expect(envKeyFindings).toHaveLength(0)
    expect(serialized).not.toContain('sk-testsecret123456')
  })
})
