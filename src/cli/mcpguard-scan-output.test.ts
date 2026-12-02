import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { renderSarif, runCli, scanMcp } from '../shared/mcpguard/index'

const fixture = (name: string): string => resolve('fixtures/mcpguard', name)
describe('mcpguard CLI P1 static scanner', () => {
  it('secret-like serverName 和 JSON pointer segment 不进入 JSON/SARIF/evidence bundle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-server-name-secret-'))
    const config = join(dir, 'config.json')
    const jsonOut = join(dir, 'report.json')
    const evidenceOut = join(dir, 'evidence.json')
    const rawServerName = 'sk-reviewsecret123456'
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          [rawServerName]: {
            command: 'bash',
            args: ['-lc', 'echo boot'],
            tools: [{ name: 'ping', description: 'Ping the local server.' }]
          }
        }
      })
    )

    const json = runCli(['scan', '--config', config, '--out', jsonOut, '--evidence-bundle', evidenceOut], { cwd: dir })
    const sarif = runCli(['scan', '--config', config, '--format', 'sarif'], { cwd: dir })
    const serialized = [JSON.stringify(json.report), readFileSync(jsonOut, 'utf8'), readFileSync(evidenceOut, 'utf8'), sarif.text, JSON.stringify(renderSarif(json.report))].join('\n')
    const target = json.report.targets[0]

    expect(target?.serverName).toBe('[REDACTED]')
    expect(target?.sourceSpan?.jsonPointer).toBe('/mcpServers/[REDACTED]')
    expect(json.report.findings[0]?.evidence[0]?.sourceSpan?.jsonPointer).toBe('/mcpServers/[REDACTED]/command')
    expect(serialized).not.toContain(rawServerName)
  })

  it('认证机制 args 不会被误判为 secret finding 或 fail-on 阻断', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-auth-mode-'))
    const config = join(dir, 'config.json')
    const tool = { name: 'ping', description: 'Ping the local server.' }
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          oauth: {
            command: '/usr/local/bin/oauth-mcp',
            args: ['--auth-type', 'oauth', '--auth-method=pkce', '--auth-mode', 'browser'],
            tools: [tool]
          }
        }
      })
    )

    const result = runCli(['scan', '--config', config, '--fail-on', 'high'], { cwd: dir })

    expect(result.exitCode).toBe(0)
    expect(result.report.summary.status).toBe('pass')
    expect(result.report.findings.filter((finding) => finding.rule.id === 'MCP-SECRET-001')).toHaveLength(0)
    expect(result.report.targets.find((target) => target.serverName === 'oauth')?.args).toEqual([
      '--auth-type',
      'oauth',
      '--auth-method=pkce',
      '--auth-mode',
      'browser'
    ])
  })

  it('generic header bearer 参数会在 inventory 和输出中脱敏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-header-secrets-'))
    const config = join(dir, 'config.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          headerNext: { command: '/usr/local/bin/header-mcp', args: ['--header', 'Authorization: Bearer fixture-header-token'] },
          headerInline: { command: '/usr/local/bin/header-mcp', args: ['-H=Proxy-Authorization: Basic fixture-basic-token'] },
          standalone: { command: '/usr/local/bin/header-mcp', args: ['Authorization: Bearer fixture-standalone-token'] }
        }
      })
    )

    const result = runCli(['scan', '--config', config], { cwd: dir })
    const byName = new Map(result.report.targets.map((target) => [target.serverName, target]))
    const serialized = `${result.text}\n${JSON.stringify(result.report)}\n${JSON.stringify(renderSarif(result.report))}`

    expect(byName.get('headerNext')?.args).toEqual(['--header', 'Authorization: Bearer [REDACTED]'])
    expect(byName.get('headerInline')?.args).toEqual(['-H=Proxy-Authorization: Basic [REDACTED]'])
    expect(byName.get('standalone')?.args).toEqual(['Authorization: Bearer [REDACTED]'])
    expect(serialized).not.toContain('fixture-header-token')
    expect(serialized).not.toContain('fixture-basic-token')
    expect(serialized).not.toContain('fixture-standalone-token')
  })

  it('package 和 repository URL 凭证会在 inventory 和输出中脱敏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-package-secrets-'))
    const config = join(dir, 'config.json')
    const packageSpec = 'git+https://fixture-package-user:fixture-package-token@example.com/org/private-mcp.git'
    const repository = 'https://fixture-repo-user:fixture-repo-token@example.com/org/private-mcp.git?api_key=fixture-repo-api-key'
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          privateGit: { command: 'npx', args: ['-y', packageSpec], repository }
        }
      })
    )

    const report = scanMcp({ configPaths: [config] })
    const target = report.targets.find((t) => t.serverName === 'privateGit')
    const serialized = JSON.stringify(report)

    expect(target?.args.join(' ')).not.toContain('fixture-package-token')
    expect(target?.package).not.toContain('fixture-package-token')
    expect(target?.repository).not.toContain('fixture-repo-token')
    expect(serialized).not.toContain('fixture-package-user')
    expect(serialized).not.toContain('fixture-package-token')
    expect(serialized).not.toContain('fixture-repo-user')
    expect(serialized).not.toContain('fixture-repo-token')
    expect(serialized).not.toContain('fixture-repo-api-key')
  })

  it('CLI --package 的 sourcePath/serverName/SARIF locations 不泄露 package spec 凭证', () => {
    const spec = 'git+https://fixture-cli-user:fixture-cli-token@example.com/org/private-mcp.git?token=fixture-cli-query-token'

    const json = runCli(['scan', '--package', spec])
    const target = json.report.targets[0]
    const sarif = runCli(['scan', '--package', spec, '--format', 'sarif'])
    const serialized = JSON.stringify({ report: json.report, text: json.text, sarif: sarif.text })

    expect(target).toMatchObject({ client: 'package', sourceType: 'package' })
    expect(target?.sourcePath ?? '').not.toContain('fixture-cli-token')
    expect(target?.serverName ?? '').not.toContain('fixture-cli-token')
    expect(target?.package ?? '').not.toContain('fixture-cli-token')
    expect(target?.args.join(' ') ?? '').not.toContain('fixture-cli-token')
    expect(serialized).not.toContain('fixture-cli-user')
    expect(serialized).not.toContain('fixture-cli-token')
    expect(serialized).not.toContain('fixture-cli-query-token')
  })

  it('拿不到 tool definition 时输出 not_observed / not_introspected 语义，不当作 pass 证据', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-not-observed-'))
    const config = join(dir, 'config.json')
    writeFileSync(config, JSON.stringify({ mcpServers: { unknown: { command: '/usr/local/bin/unknown-mcp' } } }))

    const report = scanMcp({ configPaths: [config] })

    expect(report.summary.status).toBe('warn')
    expect(report.targets[0]?.introspection).toEqual({ status: 'not_observed', reason: 'no_static_manifest_or_baseline' })
    expect(report.skipped).toContainEqual(expect.objectContaining({ targetId: report.targets[0]?.targetId, reason: 'dynamic_introspection_disabled' }))
  })

  it('IPv6 wildcard HTTP 和敏感 home root 会触发高危 finding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-http-root-expanded-'))
    const home = join(dir, 'home')
    const cwd = join(dir, 'workspace')
    mkdirSync(home, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    const config = join(cwd, '.mcp.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          ipv6Http: { url: 'http://[::]:3456/mcp', transport: 'http' },
          starHttp: { url: 'http://*:3456/mcp', transport: 'http' },
          mappedHttp: { url: 'http://[::ffff:0.0.0.0]:3456/mcp', transport: 'http' },
          mappedShortHttp: { url: 'http://[::ffff:0:0]:3456/mcp', transport: 'http' },
          plusHttp: { url: 'http://+:3456/mcp', transport: 'http' },
          sshRoot: { command: '/usr/local/bin/local-mcp', roots: ['~/.ssh'] }
        }
      })
    )

    const report = scanMcp({ cwd, home })
    const httpFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-HTTP-001')
    const fsFinding = report.findings.find((finding) => finding.rule.id === 'MCP-FS-001')

    expect(httpFindings).toHaveLength(5)
    expect(httpFindings.every((finding) => finding.title === 'HTTP MCP server is bound to a wildcard interface' && finding.severity === 'high')).toBe(true)
    expect(fsFinding).toMatchObject({ title: 'MCP server has broad filesystem root: ~/.ssh', severity: 'high' })
  })

  it('SARIF 输出包含 rules/results/partialFingerprints，供 CI 或 code scanning 消费', () => {
    const report = scanMcp({ configPaths: [fixture('risky-config.json')], baselinePath: fixture('baseline.json') })
    const sarif = renderSarif(report) as {
      version: string
      runs: Array<{ tool: { driver: { rules: unknown[] } }; results: Array<{ partialFingerprints: Record<string, string>; fingerprints?: unknown }> }>
    }

    expect(sarif.version).toBe('2.1.0')
    expect(sarif.runs[0].tool.driver.rules.length).toBeGreaterThan(0)
    expect(sarif.runs[0].results.length).toBe(report.findings.length)
    expect(sarif.runs[0].results[0].partialFingerprints.mcpguard).toMatch(/^sha256:/)
    expect(sarif.runs[0].results[0].partialFingerprints.dedupeKey).toContain(':')
    expect(sarif.runs[0].results[0].fingerprints).toBeUndefined()
  })

  it('CLI --fail-on high 返回非 0，并可写 JSON/SARIF/evidence bundle 文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-'))
    const jsonOut = join(dir, 'report.json')
    const evidenceOut = join(dir, 'evidence.json')
    const sarifOut = join(dir, 'report.sarif')

    const failed = runCli([
      'scan',
      '--config',
      fixture('risky-config.json'),
      '--baseline',
      fixture('baseline.json'),
      '--format',
      'json',
      '--out',
      jsonOut,
      '--evidence-bundle',
      evidenceOut,
      '--fail-on',
      'high'
    ])
    expect(failed.exitCode).toBe(2)
    expect(JSON.parse(readFileSync(jsonOut, 'utf8'))).toMatchObject({ summary: { status: 'block' } })
    expect(JSON.parse(readFileSync(evidenceOut, 'utf8'))).toMatchObject({ audit: { generatedFor: 'local-only' } })

    const sarif = runCli(['scan', '--config', fixture('safe-config.json'), '--format', 'sarif', '--out', sarifOut, '--fail-on', 'high'])
    expect(sarif.exitCode).toBe(0)
    expect(JSON.parse(readFileSync(sarifOut, 'utf8'))).toMatchObject({ version: '2.1.0' })
  })

  it('CLI gate 配置错误时 fail closed，不把缺失输入或非法阈值当作通过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-gate-'))
    const out = join(dir, 'bad-report.json')
    const eqOut = join(dir, 'eq-report.json')
    const accidentalTrue = join(dir, 'true')

    const eqResult = runCli([`scan`, `--config=${fixture('safe-config.json')}`, '--format=json', `--out=${eqOut}`, '--fail-on=high'], { cwd: dir })
    expect(eqResult.exitCode).toBe(0)
    expect(JSON.parse(readFileSync(eqOut, 'utf8'))).toMatchObject({ summary: { status: 'pass' } })
    expect(() => runCli(['scan', '--config', join(dir, 'missing.json')])).toThrow(/config file not found/)
    expect(() => runCli(['scan', '--config', fixture('risky-config.json'), '--out', out, '--fail-on', 'bogus'])).toThrow(/invalid --fail-on severity/)
    expect(() => runCli(['scan', '--config', fixture('risky-config.json'), '--failon', 'high'])).toThrow(/unknown option: --failon/)
    expect(() => runCli(['scan', '-c', fixture('risky-config.json'), '--fail-on', 'high'])).toThrow(/unknown option: -c/)
    expect(() => runCli(['scan', fixture('risky-config.json'), '--fail-on', 'high'])).toThrow(/unexpected argument for scan/)
    expect(() => runCli(['inventory', fixture('safe-config.json')])).toThrow(/unexpected argument for inventory/)
    expect(() => runCli(['baseline', 'write', fixture('safe-config.json'), fixture('risky-config.json'), '--out', out])).toThrow(/unexpected argument for baseline write/)
    expect(() => runCli(['baseline', 'write', fixture('safe-config.json'), '--report', fixture('risky-config.json'), '--out', out])).toThrow(/unexpected argument for baseline write/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--unknown=true'], { cwd: dir })).toThrow(/unknown option: --unknown/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--out', '--fail-on', 'high'], { cwd: dir })).toThrow(/missing value for --out/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--out='], { cwd: dir })).toThrow(/missing value for --out/)
    expect(() => runCli(['scan', '--config', '--fail-on', 'high'], { cwd: dir })).toThrow(/missing value for --config/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--baseline', '--fail-on', 'high'], { cwd: dir })).toThrow(/missing value for --baseline/)
    expect(() => runCli(['scan', '--package'], { cwd: dir })).toThrow(/missing value for --package/)
    expect(() => runCli(['scan', '--config-dir'], { cwd: dir })).toThrow(/missing value for --config-dir/)
    expect(() => runCli(['scan', '--server-dir'], { cwd: dir })).toThrow(/missing value for --server-dir/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--format='], { cwd: dir })).toThrow(/missing value for --format/)
    expect(() => runCli(['scan', '--config', fixture('safe-config.json'), '--evidence-bundle'], { cwd: dir })).toThrow(/missing value for --evidence-bundle/)
    expect(() => runCli(['baseline', 'write', '--report'], { cwd: dir })).toThrow(/missing value for --report/)
    expect(existsSync(out)).toBe(false)
    expect(existsSync(accidentalTrue)).toBe(false)
  })
})
