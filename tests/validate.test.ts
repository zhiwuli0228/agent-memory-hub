import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { commitKnowledge } from '../src/core/store.js'
import { createProposal } from '../src/core/store.js'
import { validateHub } from '../src/core/validate.js'
import type { LedgerRecord } from '../src/core/ledger.js'
import type { KnowledgeType } from '../src/core/types.js'

function helpers() {
  return {
    readSequences: (root: string) => ({}),
    writeSequences: () => {},
    appendLedger: (root: string, record: LedgerRecord) => {},
  }
}

function tempHub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-validate-'))
  initHub(root)
  return root
}

describe('extraction validation (ADR-0011 gate)', () => {
  it('an empty hub validates clean', () => {
    const report = validateHub(tempHub())
    expect(report.ok).toBe(true)
    expect(report.checked.knowledge).toBe(0)
  })

  it('valid accepted entries pass', () => {
    const root = tempHub()
    commitKnowledge(root, { type: 'knowledge', title: '合格条目', summary: '摘要', scope: { level: 'global' }, tags: [], body: '正文', sourceRefs: ['note:t'] }, helpers())
    const report = validateHub(root)
    expect(report.ok).toBe(true)
    expect(report.checked.knowledge).toBe(1)
  })

  it('a broken frontmatter file is an error (CI gate blocks)', () => {
    const root = tempHub()
    commitKnowledge(root, { type: 'knowledge', title: '正常', summary: '摘要', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'] }, helpers())
    writeFileSync(join(root, 'knowledge', 'knowledge', 'BROKEN-000001.md'), '---\nid: BROKEN-000001\nstatus: nonsense\ntype: knowledge\ntitle: x\n---\nbody')
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.file.includes('BROKEN-000001'))).toBe(true)
  })

  it('a duplicate id across files is an error', () => {
    const root = tempHub()
    commitKnowledge(root, { type: 'knowledge', title: '第一条', summary: '摘要', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'] }, helpers())
    writeFileSync(join(root, 'knowledge', 'knowledge', 'KNO-000001-dup.md'), '---\nid: KNO-000001\nversion: 1\nstatus: accepted\ntype: knowledge\ntitle: 重复 id\nsummary: s\nscope: global\n---\nbody')
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.message.includes('duplicate id'))).toBe(true)
  })

  it('a proposal whose supersedes target is missing is an error', () => {
    const root = tempHub()
    createProposal(root, { type: 'knowledge', title: '重萃取提案', summary: '摘要', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'], supersedes: ['KNO-999999'] }, helpers())
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.message.includes('supersedes target'))).toBe(true)
  })

  it('a well-formed L2 scenario with linked L1 passes', () => {
    const root = tempHub()
    commitKnowledge(root, { type: 'knowledge', title: '原子一', summary: 's', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'] }, helpers())
    commitKnowledge(root, { type: 'knowledge', title: '原子二', summary: 's', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'] }, helpers())
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'SCN-000001.md'),
      ['---', 'id: SCN-000001', 'version: 1', 'status: accepted', 'type: knowledge', 'title: 场景一', 'summary: s', 'scope: global',
        'layer: L2', 'layer_role: scenario', 'scenario_trigger: 网关 502', 'scenario_context: 生产', 'scenario_outcome: 连接池耗尽',
        'scenario_refs: KNO-000001 KNO-000002', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(true)
    expect(report.warnings.filter((w) => w.file.includes('SCN-000001'))).toEqual([])
  })

  it('an L2 scenario without scenario_refs warns but still validates', () => {
    const root = tempHub()
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'SCN-000002.md'),
      ['---', 'id: SCN-000002', 'version: 1', 'status: accepted', 'type: knowledge', 'title: 空场景', 'summary: s', 'scope: global',
        'layer: L2', 'layer_role: scenario', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(true)
    expect(report.warnings.some((w) => w.file.includes('SCN-000002') && w.message.includes('scenario_refs'))).toBe(true)
  })

  it('layer_role that contradicts layer is an error', () => {
    const root = tempHub()
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'KNO-000010.md'),
      ['---', 'id: KNO-000010', 'version: 1', 'status: accepted', 'type: knowledge', 'title: 矛盾角色', 'summary: s', 'scope: global',
        'layer: L2', 'layer_role: atomic', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.message.includes('does not match layer'))).toBe(true)
  })

  it('scenario fields on a non-L2 entry are an error', () => {
    const root = tempHub()
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'KNO-000011.md'),
      ['---', 'id: KNO-000011', 'version: 1', 'status: accepted', 'type: knowledge', 'title: 误挂场景字段', 'summary: s', 'scope: global',
        'layer: L1', 'scenario_refs: KNO-000010', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.message.includes('scenario_* fields present on L1'))).toBe(true)
  })

  it('derived_from pointing at a missing id is an error', () => {
    const root = tempHub()
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'DEC-000001.md'),
      ['---', 'id: DEC-000001', 'version: 1', 'status: accepted', 'type: decision', 'title: 悬空核心', 'summary: s', 'scope: global',
        'layer: L3', 'layer_role: core', 'core_principle: p', 'derived_from: SCN-999999', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(false)
    expect(report.errors.some((e) => e.message.includes('derived_from target SCN-999999'))).toBe(true)
  })

  it('a complete L3 core with real derived_from passes', () => {
    const root = tempHub()
    commitKnowledge(root, { type: 'knowledge', title: '原子三', summary: 's', scope: { level: 'global' }, tags: [], body: 'x', sourceRefs: ['n'] }, helpers())
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'SCN-000003.md'),
      ['---', 'id: SCN-000003', 'version: 1', 'status: accepted', 'type: knowledge', 'title: 场景三', 'summary: s', 'scope: global',
        'layer: L2', 'layer_role: scenario', 'scenario_refs: KNO-000001', '---', 'body'].join('\n'),
    )
    writeFileSync(
      join(root, 'knowledge', 'knowledge', 'DEC-000002.md'),
      ['---', 'id: DEC-000002', 'version: 1', 'status: accepted', 'type: decision', 'title: 完整核心', 'summary: s', 'scope: global',
        'layer: L3', 'layer_role: core', 'core_principle: 先隔离再定位', 'core_applies_to: 线上故障',
        'derived_from: SCN-000003', '---', 'body'].join('\n'),
    )
    const report = validateHub(root)
    expect(report.ok).toBe(true)
  })
})
