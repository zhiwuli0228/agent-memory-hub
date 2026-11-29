import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, commitProposal, createProposal, deprecateEntry, getEntry, listEntries, listProposals } from '../src/core/store.js'
import { main } from '../src/cli.js'
import { rollbackDistill } from '../src/core/distill.js'
import type { LedgerRecord } from '../src/core/ledger.js'

function helpers() {
  return {
    readSequences,
    writeSequences,
    appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
  }
}

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-retire-'))
  initHub(root)
  return root
}

function entry(root: string, title: string): string {
  return commitKnowledge(
    root,
    {
      type: 'knowledge',
      title,
      summary: `${title} 摘要`,
      scope: { level: 'global' },
      tags: ['test'],
      body: `${title} 正文`,
      sourceRefs: ['note: test'],
      actor: 'human',
    },
    helpers(),
  ).id
}

function distillProposal(root: string, sources: string[], runId = 'RUN-RETIRE-1') {
  return createProposal(
    root,
    {
      type: 'knowledge',
      title: `蒸馏结果 ${Math.random().toString(36).slice(2, 7)}`,
      summary: '把多条 L1 蒸馏成一条 L2',
      scope: { level: 'global' },
      tags: ['distill'],
      body: '## 结论\n蒸馏后的结论。',
      sourceRefs: ['note: distilled from the listed entries'],
      distilledFrom: sources,
      origin: 'distill',
      originId: runId,
    },
    helpers(),
  )
}

describe('distillation provenance: source retirement + rollback', () => {
  it('stores distilled_from on the proposal and derived_from on approval', () => {
    const root = hub()
    const a = entry(root, '来源 A')
    const b = entry(root, '来源 B')
    const proposal = distillProposal(root, [a, b])
    const stored = listProposals(root).find((p) => p.id === proposal.id)
    expect(stored?.frontmatter.extra['distilled_from']).toBe(`${a} ${b}`)
    const committed = commitProposal(root, stored!, helpers())
    expect('disputed' in committed && committed.disputed).toBe(false)
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(committed.knowledgeId).toMatch(/^KNO-/)
    expect(committed.derivedFrom).toEqual([a, b])
    expect(getEntry(root, committed.knowledgeId).frontmatter.extra['derived_from']).toBe(`${a} ${b}`)
  })

  it('approval retires the sources and ledger-links them to the distilled entry', () => {
    const root = hub()
    const a = entry(root, '来源 A')
    const b = entry(root, '来源 B')
    const keep = entry(root, '不相关来源')
    const committed = (() => {
      const proposal = distillProposal(root, [a, b])
      return commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers())
    })()
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(committed.retiredSources?.sort()).toEqual([a, b].sort())
    expect(getEntry(root, a).frontmatter.status).toBe('deprecated')
    expect(getEntry(root, b).frontmatter.status).toBe('deprecated')
    expect(getEntry(root, keep).frontmatter.status).toBe('accepted')
    const ledger = readLedger(ledgerPath(root))
    const links = ledger.filter((r) => (r as Record<string, unknown>)['type'] === 'knowledge.retired_by_distill')
    expect(links).toHaveLength(2)
    expect(links.every((r) => (r as Record<string, unknown>)['distilledInto'] === committed.knowledgeId)).toBe(true)
  })

  it('rollback restores exactly the sources retired by that distilled entry', () => {
    const root = hub()
    const a = entry(root, '来源 A')
    const b = entry(root, '来源 B')
    const unrelatedDeprecated = entry(root, '无关但已废弃')
    // Deprecate an unrelated entry first; rollback must not touch it.
    deprecateEntry(root, unrelatedDeprecated, 'manual', { appendLedger: helpers().appendLedger })
    const proposal = distillProposal(root, [a, b])
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers())
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    const result = rollbackDistill(root, committed.knowledgeId)
    expect(result.restored.sort()).toEqual([a, b].sort())
    expect(result.derivedDeprecated).toBe(false)
    expect(getEntry(root, a).frontmatter.status).toBe('accepted')
    expect(getEntry(root, b).frontmatter.status).toBe('accepted')
    expect(getEntry(root, unrelatedDeprecated).frontmatter.status).toBe('deprecated')
    // Idempotent: a second rollback restores nothing.
    expect(rollbackDistill(root, committed.knowledgeId).restored).toEqual([])
  })

  it('retireSources:false keeps sources accepted but preserves the provenance link', () => {
    const root = hub()
    const a = entry(root, '来源 A')
    const proposal = distillProposal(root, [a])
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers(), { retireSources: false })
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(committed.retiredSources).toBeUndefined()
    expect(getEntry(root, a).frontmatter.status).toBe('accepted')
    expect(getEntry(root, committed.knowledgeId).frontmatter.extra['derived_from']).toBe(a)
    expect(rollbackDistill(root, committed.knowledgeId).restored).toEqual([])
  })

  it('full revert: deprecate the distilled entry and restore its sources', () => {
    const root = hub()
    const a = entry(root, '来源 A')
    const proposal = distillProposal(root, [a])
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers())
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    const result = rollbackDistill(root, committed.knowledgeId, { deprecateDerived: true, reason: 'quality issue' })
    expect(result.derivedDeprecated).toBe(true)
    expect(getEntry(root, a).frontmatter.status).toBe('accepted')
    expect(getEntry(root, committed.knowledgeId).frontmatter.status).toBe('deprecated')
  })

  it('distill origin does not treat originId as an upsert target (KNO id, not RUN id)', () => {
    const root = hub()
    const source = entry(root, '来源 A')
    const proposal = distillProposal(root, [source], 'RUN-NOT-AN-ID')
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers())
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(committed.knowledgeId).toMatch(/^KNO-/)
    expect(committed.knowledgeId).not.toBe('RUN-NOT-AN-ID')
    expect(getEntry(root, committed.knowledgeId).frontmatter.id).toBe(committed.knowledgeId)
  })

  it('distill + supersedes bumps the target and never retires it', () => {
    const root = hub()
    const source = entry(root, '来源 A')
    const target = entry(root, '被修订目标')
    const proposal = createProposal(root, {
      type: 'knowledge',
      title: '带 supersedes 的蒸馏',
      summary: '修订目标并把来源 A 蒸馏进来',
      scope: { level: 'global' },
      tags: ['distill'],
      body: '新版本正文',
      sourceRefs: ['note: n'],
      distilledFrom: [source],
      supersedes: [target],
      origin: 'distill',
      originId: 'RUN-SUPERSEDE-1',
    }, helpers())
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === proposal.id)!, helpers())
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(committed.knowledgeId).toBe(target)
    expect(committed.version).toBe(2)
    expect(getEntry(root, target).frontmatter.status).toBe('accepted')
    expect(getEntry(root, source).frontmatter.status).toBe('deprecated')
  })

  it('rejects distilledFrom that points at an unknown entry', () => {
    const root = hub()
    expect(() => distillProposal(root, ['KNO-999999'])).toThrow(/unknown entry/)
  })

  it('rollback refuses an entry without derived_from', () => {
    const root = hub()
    const plain = entry(root, '普通条目')
    expect(() => rollbackDistill(root, plain)).toThrow(/no derived_from/)
  })

  it('CLI approve retires sources and CLI rollback restores them', () => {
    const root = hub()
    const source = entry(root, 'CLI 来源')
    const proposal = distillProposal(root, [source])
    expect(main(['inbox', 'approve', proposal.id, '--root', root])).toBe(0)
    expect(getEntry(root, source).frontmatter.status).toBe('deprecated')
    const derived = listEntries(root).find((e) => e.frontmatter.extra['derived_from'] === source)
    expect(derived).toBeDefined()
    expect(main(['distill', 'rollback', '--derived', derived?.frontmatter.id ?? '', '--root', root])).toBe(0)
    expect(getEntry(root, source).frontmatter.status).toBe('accepted')
  })

  it('CLI approve --no-retire-sources keeps the L1 accepted', () => {
    const root = hub()
    const source = entry(root, 'CLI 保留来源')
    const proposal = distillProposal(root, [source])
    expect(main(['inbox', 'approve', proposal.id, '--root', root, '--no-retire-sources'])).toBe(0)
    expect(getEntry(root, source).frontmatter.status).toBe('accepted')
  })
})
