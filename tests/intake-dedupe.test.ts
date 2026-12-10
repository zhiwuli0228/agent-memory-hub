import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, createProposal, listProposals } from '../src/core/store.js'

function helpers(root: string) {
  return {
    readSequences,
    writeSequences,
    appendLedger: (r: string, record: Parameters<typeof appendLedger>[1]) => appendLedger(ledgerPath(r), record),
  }
}

function fresh() {
  const root = mkdtempSync(join(tmpdir(), 'amh-dedupe-'))
  initHub(root)
  return { root, h: helpers(root) }
}

describe('memory intake dedupe', () => {
  it('absorbs new evidence into a near-identical pending proposal instead of creating a twin', () => {
    const { root, h } = fresh()
    const first = createProposal(root, {
      type: 'process',
      title: '会话记忆提交：同一结论不要重复提案',
      summary: '每次会话结束后应把结论并入已有提案，而不是新建一条重复条目',
      scope: { level: 'project', workspaceId: 'w' },
      tags: ['memory'],
      body: 'body A',
      sourceRefs: ['note: 原文 A'],
      actor: 'model',
    }, h)
    const second = createProposal(root, {
      type: 'process',
      title: '会话记忆提交：同一结论不要重复提案',
      summary: '每次会话结束后应把结论并入已有提案，而不是新建一条重复条目',
      scope: { level: 'project', workspaceId: 'w' },
      tags: ['memory'],
      body: 'body B',
      sourceRefs: ['note: 原文 B'],
      actor: 'model',
    }, h)
    expect(second.id).toBe(first.id)
    expect(second.duplicate?.kind).toBe('pending')
    expect(second.duplicate?.mergedEvidence).toBe(true)
    expect(listProposals(root)).toHaveLength(1)
    const proposal = listProposals(root)[0]!
    expect(proposal.frontmatter.extra['source_refs']).toContain('原文 B')
  })

  it('turns a near-identical accepted submission into a supersedes revision', () => {
    const { root, h } = fresh()
    const entry = commitKnowledge(root, {
      type: 'process',
      title: 'DSH 插件构建后必须重启宿主',
      summary: 'Host 代码改动必须重启 DSH 进程才能生效，Client 改动强刷即可',
      scope: { level: 'project', workspaceId: 'w' },
      tags: ['dsh'],
      body: 'old body',
      sourceRefs: ['note: old'],
      actor: 'test',
    }, h)
    const proposal = createProposal(root, {
      type: 'process',
      title: 'DSH 插件构建后必须重启宿主',
      summary: 'Host 代码改动必须重启 DSH 进程才能生效，Client 改动强刷即可',
      scope: { level: 'project', workspaceId: 'w' },
      tags: ['dsh'],
      body: 'new body',
      sourceRefs: ['note: new'],
      actor: 'model',
    }, h)
    expect(proposal.autoSupersedes).toBe(entry.id)
    expect(proposal.duplicate?.kind).toBe('accepted')
    expect(listProposals(root)).toHaveLength(1)
    expect(listProposals(root)[0]?.frontmatter.extra['supersedes']).toBe(entry.id)
  })
})
