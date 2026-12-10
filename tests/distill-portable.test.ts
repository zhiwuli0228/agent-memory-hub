import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { main } from '../src/cli.js'
import { initHub } from '../src/core/hub.js'
import { createProposal, listProposals } from '../src/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { defaultDistillConfig, portableDistillPrompt, writeDistillConfig } from '../src/core/distill.js'

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-portable-'))
  initHub(root)
  return root
}

function writeJson(dir: string, name: string, value: unknown): string {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
  return path
}

describe('portable distillation without DSH', () => {
  it('memhub propose creates PENDING candidates with the distill batch wiring', () => {
    const root = hub()
    const input = writeJson(root, 'proposals.json', [
      {
        type: 'knowledge',
        title: '可移植提议一',
        summary: '平台无 MCP 时用 CLI 写 pending',
        body: '## 结论\nCLI propose 只写 pending。',
        sourceRefs: ['note: CLI propose 只写 pending，人工批准后入库'],
        tags: ['distill'],
        origin: 'distill',
        originId: 'RUN-PORTABLE-1',
      },
      {
        type: 'process',
        title: '可移植提议二',
        summary: '批量数组也支持',
        body: 'body',
        sourceRefs: ['note: second'],
        origin: 'distill',
        originId: 'RUN-PORTABLE-1',
      },
    ])
    expect(main(['propose', '--root', root, '--input', input])).toBe(0)
    const proposals = listProposals(root)
    expect(proposals).toHaveLength(2)
    expect(proposals.every((p) => p.frontmatter.extra['origin'] === 'distill')).toBe(true)
    expect(proposals.every((p) => p.frontmatter.extra['origin_id'] === 'RUN-PORTABLE-1')).toBe(true)
    // Nothing landed in knowledge/.
    expect(() => readFileSync(join(root, 'knowledge', 'knowledge', proposals[0]?.id ?? 'missing.md'))).toThrow()
  })

  it('rejects origin="distill" without originId (would land in the wrong queue)', () => {
    const root = hub()
    const input = writeJson(root, 'bad.json', {
      type: 'knowledge',
      title: '漏了批次号',
      summary: 's',
      body: 'b',
      sourceRefs: ['note: n'],
      origin: 'distill',
    })
    expect(main(['propose', '--root', root, '--input', input])).toBe(1)
    expect(listProposals(root)).toHaveLength(0)
  })

  it('rejects a distill proposal without evidence and a twin title without supersedes', () => {
    const root = hub()
    const helpers = {
      readSequences,
      writeSequences,
      appendLedger: (r: string, record: Parameters<typeof appendLedger>[1]) => appendLedger(ledgerPath(r), record),
    }
    expect(() => createProposal(root, {
      type: 'knowledge',
      title: '没有证据的蒸馏结论',
      summary: '没有证据',
      scope: { level: 'project', workspaceId: 'w' },
      tags: [],
      body: 'b',
      sourceRefs: [],
      origin: 'distill',
      originId: 'RUN-20261207-a',
    }, helpers)).toThrow(/sourceRefs/)

    const first = createProposal(root, {
      type: 'knowledge',
      title: '蒸馏双胞胎测试标题',
      summary: '第一条',
      scope: { level: 'project', workspaceId: 'w' },
      tags: [],
      body: 'b',
      sourceRefs: ['note: 原文证据'],
      origin: 'distill',
      originId: 'RUN-20261207-a',
    }, helpers)
    expect(() => createProposal(root, {
      type: 'knowledge',
      title: '蒸馏 双胞胎 测试标题',
      summary: '第二条',
      scope: { level: 'project', workspaceId: 'w' },
      tags: [],
      body: 'b',
      sourceRefs: ['note: 原文证据'],
      origin: 'distill',
      originId: 'RUN-20261207-a',
    }, helpers)).toThrow(/same title/)

    // A deliberate revision is allowed when it points at the target.
    expect(() => createProposal(root, {
      type: 'knowledge',
      title: '蒸馏双胞胎测试标题',
      summary: '修订版',
      scope: { level: 'project', workspaceId: 'w' },
      tags: [],
      body: 'b',
      sourceRefs: ['note: 原文证据'],
      origin: 'distill',
      originId: 'RUN-20261207-a',
      supersedes: [first.id],
    }, helpers)).not.toThrow()
  })

  it('core createProposal enforces originId for origin="distill"', () => {
    const root = hub()
    const helpers = {
      readSequences,
      writeSequences,
      appendLedger: (r: string, record: Parameters<typeof appendLedger>[1]) => appendLedger(ledgerPath(r), record),
    }
    expect(() => createProposal(root, {
      type: 'knowledge',
      title: '无批次号',
      summary: 's',
      scope: { level: 'project', workspaceId: 'w' },
      tags: [],
      body: 'b',
      sourceRefs: ['note: n'],
      origin: 'distill',
    }, helpers)).toThrow(/originId/)
    expect(listProposals(root)).toHaveLength(0)
  })

  it('portable prompt is self-contained and names both channels + the hard constraints', () => {
    const config = {
      ...defaultDistillConfig(),
      enabled: true,
      model: { provider: 'p', model: 'm' },
      scope: { types: ['decision'], includeTags: ['api'], excludeTags: [], destination: 'project' as const },
      batch: { maxCandidates: 9, shardEvents: 200 },
      thresholds: { ...defaultDistillConfig().thresholds, duplicateSimilarity: 0.8, minEvidenceRefs: 2 },
    }
    const prompt = portableDistillPrompt('E:\\hub', config, { cliPath: 'E:\\pkg\\dist\\cli.js' })
    expect(prompt).toContain('任意平台版')
    expect(prompt).toContain('memory_distill')
    expect(prompt).toContain('memhub mcp --root "E:\\\\hub"')
    expect(prompt).toContain('distill due')
    expect(prompt).toContain('propose --root')
    expect(prompt).toContain('types=decision')
    expect(prompt).toContain('最多 9 条候选')
    expect(prompt).toContain('duplicate=0.8')
    expect(prompt).toContain('绝不')
    expect(prompt).toContain('memory_commit')
    expect(prompt).toContain('extract done')
    expect(prompt).toContain('skills/memory-distill/SKILL.md')
    const scoped = portableDistillPrompt('E:\\hub', config, { workspace: 'proj-a' })
    expect(scoped).toContain('--workspace "proj-a"')
    expect(scoped).toContain('工作区身份：proj-a')
  })

  it('memhub distill prompt exits 0 for any initialized hub (plain text mode)', () => {
    const root = hub()
    writeDistillConfig(root, { enabled: true, thresholds: { minEvents: 2 } })
    expect(main(['distill', 'prompt', '--root', root])).toBe(0)
  })
})
