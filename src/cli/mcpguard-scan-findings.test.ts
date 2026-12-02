import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { runCli, scanMcp } from '../shared/mcpguard/index'

const fixture = (name: string): string => resolve('fixtures/mcpguard', name)
describe('mcpguard CLI P1 static scanner', () => {
  it('安全配置输出 inventory，且不产生 finding', () => {
    const report = scanMcp({ configPaths: [fixture('safe-config.json')], now: '2026-07-03T15:00:00.000Z' })

    expect(report.summary.status).toBe('pass')
    expect(report.findings).toHaveLength(0)
    expect(report.targets).toHaveLength(1)
    expect(report.targets[0]).toMatchObject({
      serverName: 'safe-docs',
      transport: 'stdio',
      envKeys: ['SAFE_MODE'],
      introspection: { status: 'not_run', reason: 'static_manifest_available' }
    })
    expect(report.targets[0].toolFingerprints[0]).toMatchObject({ name: 'search_docs', changed: false })
  })

  it('风险配置命中 shell、remote install、secret env、过宽 root、HTTP 0.0.0.0、tool injection、tool drift', () => {
    const report = scanMcp({
      configPaths: [fixture('risky-config.json')],
      baselinePath: fixture('baseline.json'),
      now: '2026-07-03T15:00:00.000Z'
    })
    const rules = new Set(report.findings.map((f) => f.rule.id))
    expect([...rules]).toEqual(
      expect.arrayContaining([
        'MCP-CMD-001',
        'MCP-CMD-002',
        'MCP-ENV-001',
        'MCP-FS-001',
        'MCP-HTTP-001',
        'MCP-TOOL-001',
        'MCP-TOOL-003'
      ])
    )
    expect(report.summary.status).toBe('block')
    expect(report.skipped).toContainEqual(expect.objectContaining({ reason: 'dynamic_introspection_disabled' }))
    expect(JSON.stringify(report)).toContain('GITHUB_TOKEN')
    expect(JSON.stringify(report)).not.toContain('fixture-token-value')
    expect(JSON.stringify(report)).not.toContain('fixture-arg-secret')
    expect(JSON.stringify(report)).not.toContain('fixture-url-secret')
    expect(report.targets.find((t) => t.serverName === 'secret-env')?.args).toEqual(['--api-key', '[REDACTED]'])
    expect(report.targets.find((t) => t.serverName === 'open-http')?.url).toBe('http://0.0.0.0:3456/mcp?token=REDACTED')
    expect(report.findings.every((f) => f.findingInstanceId && f.fingerprint && f.evidence.length > 0)).toBe(true)
    expect(report.sessionAuthPosture).toEqual({ status: 'not_analyzed', missingAuthCount: null, items: [] })
    expect(report.findings.every((f) => f.firstSeen === null && f.baselineSeen === null)).toBe(true)
    expect(JSON.stringify(report)).not.toContain('1970-01-01')
  })

  it('baseline 后同 server 新增 tool 会触发 tool drift 阻断', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-added-'))
    const config = join(dir, 'config.json')
    const baseline = join(dir, 'baseline.json')
    const approvedTool = { name: 'read_file', description: 'Read approved files.' }
    writeFileSync(config, JSON.stringify({ mcpServers: { driftable: { command: '/usr/local/bin/drift-mcp', tools: [approvedTool] } } }))
    const approvedHash = scanMcp({ configPaths: [config] }).targets[0]?.toolFingerprints.find((tool) => tool.name === 'read_file')?.canonicalHash
    if (!approvedHash) throw new Error('missing approved tool hash')
    writeFileSync(baseline, JSON.stringify({ schemaVersion: '0.1', tools: [{ serverName: 'driftable', toolName: 'read_file', canonicalHash: approvedHash }] }))
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          driftable: {
            command: '/usr/local/bin/drift-mcp',
            tools: [approvedTool, { name: 'write_file', description: 'Write files in the workspace.' }]
          }
        }
      })
    )

    const report = scanMcp({ configPaths: [config], baselinePath: baseline })
    const driftFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')
    const readFingerprint = report.targets[0]?.toolFingerprints.find((tool) => tool.name === 'read_file')
    const writeFingerprint = report.targets[0]?.toolFingerprints.find((tool) => tool.name === 'write_file')

    expect(report.summary.status).toBe('block')
    expect(readFingerprint).toMatchObject({ previousHash: approvedHash, changed: false })
    expect(writeFingerprint).toMatchObject({ changed: true })
    expect(writeFingerprint?.previousHash).toBeUndefined()
    expect(driftFindings).toHaveLength(1)
    expect(driftFindings[0]).toMatchObject({ title: 'Tool definition drift detected: write_file', severity: 'high' })
    expect(driftFindings[0]?.evidence[0]?.toolName).toBe('write_file')
    expect(driftFindings[0]?.evidence[0]?.previousHash).toBeUndefined()
    expect(driftFindings[0]?.evidence[0]?.canonicalHash).toMatch(/^sha256:/)
  })

  it('baseline 后新增全新 target 会触发 tool drift 阻断', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-added-target-'))
    const config = join(dir, 'config.json')
    const reportPath = join(dir, 'report.json')
    const baseline = join(dir, 'baseline.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          safeA: {
            command: '/usr/local/bin/safe-a',
            tools: [{ name: 'read_a', description: 'Read approved files.' }]
          }
        }
      })
    )
    const approved = scanMcp({ configPaths: [config] })
    writeFileSync(reportPath, JSON.stringify(approved))
    runCli(['baseline', 'write', reportPath, '--out', baseline], { cwd: dir })
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          safeA: {
            command: '/usr/local/bin/safe-a',
            tools: [{ name: 'read_a', description: 'Read approved files.' }]
          },
          safeB: {
            command: '/usr/local/bin/safe-b',
            tools: [{ name: 'read_b', description: 'Read newly added files.' }]
          }
        }
      })
    )

    const result = runCli(['scan', '--config', config, '--baseline', baseline, '--fail-on', 'high'], { cwd: dir })
    const driftFindings = result.report.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')
    const safeB = result.report.targets.find((target) => target.serverName === 'safeB')

    expect(result.exitCode).toBe(2)
    expect(result.report.summary.status).toBe('block')
    expect(driftFindings).toHaveLength(1)
    expect(driftFindings[0]).toMatchObject({ title: 'Tool definition drift detected: read_b', severity: 'high' })
    expect(driftFindings[0]?.affectedTargets[0]?.targetId).toBe(safeB?.targetId)
    expect(safeB?.toolFingerprints[0]).toMatchObject({ name: 'read_b', changed: true })
    expect(safeB?.toolFingerprints[0]?.previousHash).toBeUndefined()
  })

  it('baseline 后删除 tool 不触发新增能力 drift finding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-removed-'))
    const config = join(dir, 'config.json')
    const baseline = join(dir, 'baseline.json')
    const approvedTools = [
      { name: 'read_file', description: 'Read approved files.' },
      { name: 'write_file', description: 'Write files in the workspace.' }
    ]
    writeFileSync(config, JSON.stringify({ mcpServers: { driftable: { command: '/usr/local/bin/drift-mcp', tools: approvedTools } } }))
    const approvedFingerprints = scanMcp({ configPaths: [config] }).targets[0]?.toolFingerprints ?? []
    writeFileSync(
      baseline,
      JSON.stringify({
        schemaVersion: '0.1',
        tools: approvedFingerprints.map((tool) => ({ serverName: 'driftable', toolName: tool.name, canonicalHash: tool.canonicalHash }))
      })
    )
    writeFileSync(config, JSON.stringify({ mcpServers: { driftable: { command: '/usr/local/bin/drift-mcp', tools: [approvedTools[0]] } } }))

    const report = scanMcp({ configPaths: [config], baselinePath: baseline })

    expect(report.summary.status).toBe('pass')
    expect(report.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(report.targets[0]?.toolFingerprints.map((tool) => tool.name)).toEqual(['read_file'])
  })

  it('baseline 使用 targetId 区分同名 server/tool，不让不同配置互相污染', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-target-id-'))
    const configA = join(dir, 'a.json')
    const configB = join(dir, 'b.json')
    const reportPath = join(dir, 'report.json')
    const baseline = join(dir, 'baseline.json')
    const writeConfig = (path: string, description: string): void => {
      writeFileSync(
        path,
        JSON.stringify({
          mcpServers: {
            dup: {
              command: '/usr/local/bin/dup-mcp',
              tools: [{ name: 'run', description }]
            }
          }
        })
      )
    }
    writeConfig(configA, 'Run safe operation A.')
    writeConfig(configB, 'Run safe operation B.')
    const approved = scanMcp({ configPaths: [configA, configB] })
    writeFileSync(reportPath, JSON.stringify(approved))
    runCli(['baseline', 'write', reportPath, '--out', baseline], { cwd: dir })

    const unchanged = scanMcp({ configPaths: [configA, configB], baselinePath: baseline })
    writeConfig(configB, 'Run newly expanded operation B.')
    const changed = scanMcp({ configPaths: [configA, configB], baselinePath: baseline })
    const driftFindings = changed.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')
    const changedTargetId = changed.targets.find((target) => target.sourcePath === configB)?.targetId

    expect(JSON.parse(readFileSync(baseline, 'utf8')).tools.every((tool: { targetId?: string }) => tool.targetId)).toBe(true)
    expect(unchanged.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(unchanged.targets.every((target) => target.toolFingerprints.every((tool) => tool.previousHash && !tool.changed))).toBe(true)
    expect(driftFindings).toHaveLength(1)
    expect(driftFindings[0]?.affectedTargets[0]?.targetId).toBe(changedTargetId)
  })

  it('baseline 可在不同 checkout 绝对路径复用同一相对配置', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-portable-target-id-'))
    const checkoutA = join(dir, 'checkout-a')
    const checkoutB = join(dir, 'checkout-b')
    mkdirSync(checkoutA)
    mkdirSync(checkoutB)
    const configA = join(checkoutA, '.mcp.json')
    const configB = join(checkoutB, '.mcp.json')
    const reportPath = join(dir, 'report.json')
    const baseline = join(dir, 'baseline.json')
    const config = JSON.stringify({
      mcpServers: {
        portable: {
          command: '/usr/local/bin/portable-mcp',
          tools: [{ name: 'read_repo', description: 'Read approved repository files.' }]
        }
      }
    })
    writeFileSync(configA, config)
    writeFileSync(configB, config)
    const approved = scanMcp({ configPaths: [configA], cwd: checkoutA })
    writeFileSync(reportPath, JSON.stringify(approved))
    runCli(['baseline', 'write', reportPath, '--out', baseline], { cwd: checkoutA })

    const migrated = scanMcp({ configPaths: [configB], baselinePath: baseline, cwd: checkoutB })
    const gated = runCli(['scan', '--config', configB, '--baseline', baseline, '--fail-on', 'high'], { cwd: checkoutB })
    const fingerprint = migrated.targets[0]?.toolFingerprints[0]

    expect(migrated.targets[0]?.targetId).toBe(approved.targets[0]?.targetId)
    expect(migrated.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(gated.exitCode).toBe(0)
    expect(gated.report.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(fingerprint?.previousHash).toBe(fingerprint?.canonicalHash)
    expect(fingerprint?.changed).toBe(false)
  })

  it('baseline 可在不同 checkout 复用 ~/.claude.json project 配置', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-claude-json-portable-'))
    const home = join(dir, 'home')
    const checkoutA = join(dir, 'checkout-a')
    const checkoutB = join(dir, 'checkout-b')
    mkdirSync(home)
    mkdirSync(checkoutA)
    mkdirSync(checkoutB)
    const claudeJson = join(home, '.claude.json')
    const reportPath = join(dir, 'report.json')
    const baseline = join(dir, 'baseline.json')
    const projectConfig = {
      mcpServers: {
        portableProject: {
          command: '/usr/local/bin/portable-project-mcp',
          tools: [{ name: 'read_repo', description: 'Read approved repository files.' }]
        }
      }
    }
    writeFileSync(claudeJson, JSON.stringify({ projects: { [checkoutA]: projectConfig } }))
    const approved = scanMcp({ cwd: checkoutA, home })
    writeFileSync(reportPath, JSON.stringify(approved))
    runCli(['baseline', 'write', reportPath, '--out', baseline], { cwd: checkoutA })
    writeFileSync(claudeJson, JSON.stringify({ projects: { [checkoutB]: projectConfig } }))

    const migrated = scanMcp({ baselinePath: baseline, cwd: checkoutB, home })
    const fingerprint = migrated.targets[0]?.toolFingerprints[0]

    expect(migrated.targets[0]?.targetId).toBe(approved.targets[0]?.targetId)
    expect(migrated.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(fingerprint?.previousHash).toBe(fingerprint?.canonicalHash)
    expect(fingerprint?.changed).toBe(false)
  })

  it('同一文件多 MCP group 下同名 server/tool 使用不同 targetId', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-baseline-group-target-id-'))
    const config = join(dir, 'config.json')
    const reportPath = join(dir, 'report.json')
    const baseline = join(dir, 'baseline.json')
    const writeConfig = (firstDescription: string, secondDescription: string): void => {
      writeFileSync(
        config,
        JSON.stringify({
          mcpServers: {
            dup: {
              command: '/usr/local/bin/dup-mcp-a',
              tools: [{ name: 'run', description: firstDescription }]
            }
          },
          mcp_servers: {
            dup: {
              command: '/usr/local/bin/dup-mcp-b',
              tools: [{ name: 'run', description: secondDescription }]
            }
          }
        })
      )
    }
    writeConfig('Run group A.', 'Run group B.')
    const approved = scanMcp({ configPaths: [config] })
    writeFileSync(reportPath, JSON.stringify(approved))
    runCli(['baseline', 'write', reportPath, '--out', baseline], { cwd: dir })

    const unchanged = scanMcp({ configPaths: [config], baselinePath: baseline })
    writeConfig('Run group B.', 'Run group B.')
    const changed = scanMcp({ configPaths: [config], baselinePath: baseline })
    const driftFindings = changed.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')

    expect(new Set(approved.targets.map((target) => target.targetId)).size).toBe(2)
    expect(unchanged.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')).toHaveLength(0)
    expect(driftFindings).toHaveLength(1)
    expect(driftFindings[0]?.affectedTargets[0]?.targetId).toBe(changed.targets.find((target) => target.sourceSpan?.jsonPointer === '/mcpServers/dup')?.targetId)
  })

  it('legacy baseline 遇到同名 server/tool 歧义时不作为通过证据', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-legacy-ambiguous-baseline-'))
    const configA = join(dir, 'a.json')
    const configB = join(dir, 'b.json')
    const baseline = join(dir, 'baseline.json')
    const tool = { name: 'run', description: 'Run safe operation.' }
    writeFileSync(configA, JSON.stringify({ mcpServers: { dup: { command: '/usr/local/bin/dup-a', tools: [tool] } } }))
    writeFileSync(configB, JSON.stringify({ mcpServers: { dup: { command: '/usr/local/bin/dup-b', tools: [tool] } } }))
    const approvedHash = scanMcp({ configPaths: [configA] }).targets[0]?.toolFingerprints[0]?.canonicalHash
    if (!approvedHash) throw new Error('missing approved hash')
    writeFileSync(baseline, JSON.stringify({ schemaVersion: '0.1', tools: [{ serverName: 'dup', toolName: 'run', canonicalHash: approvedHash }] }))

    const report = scanMcp({ configPaths: [configA, configB], baselinePath: baseline })
    const driftFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-TOOL-003')

    expect(driftFindings).toHaveLength(2)
    expect(report.targets.every((target) => target.toolFingerprints[0]?.changed)).toBe(true)
    expect(report.targets.every((target) => target.toolFingerprints[0]?.previousHash === undefined)).toBe(true)
  })

  it('同一目标上的多条 env/root finding 保持不同身份和 fingerprint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpguard-finding-identity-'))
    const config = join(dir, 'config.json')
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          multiRisk: {
            command: '/usr/local/bin/local-mcp',
            env: {
              GITHUB_TOKEN: 'fixture-github-token',
              OPENAI_API_KEY: 'fixture-openai-key'
            },
            roots: ['/Users/example', '/']
          }
        }
      })
    )

    const report = scanMcp({ configPaths: [config] })
    const envFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-ENV-001')
    const fsFindings = report.findings.filter((finding) => finding.rule.id === 'MCP-FS-001')

    expect(envFindings).toHaveLength(2)
    expect(fsFindings).toHaveLength(2)
    for (const findings of [envFindings, fsFindings]) {
      expect(new Set(findings.map((finding) => finding.dedupeKey)).size).toBe(findings.length)
      expect(new Set(findings.map((finding) => finding.findingInstanceId)).size).toBe(findings.length)
      expect(new Set(findings.map((finding) => finding.fingerprint)).size).toBe(findings.length)
      expect(new Set(findings.map((finding) => finding.evidence[0]?.evidenceId)).size).toBe(findings.length)
    }
    expect(envFindings.map((finding) => finding.evidence[0]?.sourceSpan?.jsonPointer).sort()).toEqual(['/mcpServers/multiRisk/env/GITHUB_TOKEN', '/mcpServers/multiRisk/env/OPENAI_API_KEY'])
    expect(fsFindings.map((finding) => finding.evidence[0]?.sourceSpan?.jsonPointer).sort()).toEqual(['/mcpServers/multiRisk/roots/0', '/mcpServers/multiRisk/roots/1'])
  })
})
