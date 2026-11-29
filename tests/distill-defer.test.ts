import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from '../src/core/ledger.js'
import { createProposal, deferProposal, isProposalDeferred, listProposals, reopenProposal } from '../src/core/store.js'
import { buildExtractionMaterial } from '../src/core/extract.js'
import { analyzeCurate } from '../src/core/curate.js'
import { createApiState, handleApi } from '../src/transport/server.js'
import { main } from '../src/cli.js'
import type { LedgerRecord } from '../src/core/ledger.js'

function helpers() {
  return {
    readSequences,
    writeSequences,
    appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
  }
}

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-defer-'))
  initHub(root)
  return root
}

function propose(root: string, title: string, originId?: string): string {
  return createProposal(root, {
    type: 'knowledge',
    title,
    summary: `${title} 摘要`,
    scope: { level: 'project', workspaceId: 'defer-test' },
    tags: ['defer'],
    body: 'body',
    sourceRefs: ['note: defer test'],
    ...(originId !== undefined ? { origin: 'distill', originId } : {}),
  }, helpers()).id
}

describe('deferred review state (待确认，参考材料而非知识)', () => {
  it('defer keeps the proposal, marks it, excludes it from active queues, logs it', () => {
    const root = hub()
    const active = propose(root, '活跃提案')
    const parked = propose(root, '待确认提案')
    deferProposal(root, parked, '证据不足，先留作参考', { appendLedger: helpers().appendLedger })
    const all = listProposals(root)
    expect(all).toHaveLength(2)
    expect(isProposalDeferred(all.find((p) => p.id === parked)!)).toBe(true)
    expect(isProposalDeferred(all.find((p) => p.id === active)!)).toBe(false)
    expect(all.find((p) => p.id === parked)?.frontmatter.extra['defer_reason']).toBe('证据不足，先留作参考')
    const ledger = readLedger(ledgerPath(root)).filter((r) => (r as Record<string, unknown>)['type'] === 'proposal.deferred')
    expect(ledger).toHaveLength(1)
    expect((ledger[0] as Record<string, unknown>)['proposalId']).toBe(parked)
  })

  it('material exposes deferred as reference only; pendingTitles excludes it', () => {
    const root = hub()
    const active = propose(root, '活跃提案')
    const parked = propose(root, '待确认提案', 'RUN-DEFER-1')
    deferProposal(root, parked, '等下次验证', { appendLedger: helpers().appendLedger })
    const material = buildExtractionMaterial(root)
    expect(material.pendingTitles).toContain('活跃提案')
    expect(material.pendingTitles).not.toContain('待确认提案')
    expect(material.deferred).toHaveLength(1)
    expect(material.deferred[0]?.id).toBe(parked)
    expect(material.deferred[0]?.reason).toBe('等下次验证')
    expect(material.instruction).toContain('REFERENCE ONLY')
    // Curate is about the active review queue; parked items do not count.
    const before = analyzeCurate(root)
    expect(before.proposalsAnalyzed).toBe(1)
    expect(active).toBeTruthy()
  })

  it('API splits inbox / distill / deferred and supports defer/reopen', () => {
    const root = hub()
    const active = propose(root, '日常提案')
    const distill = propose(root, '蒸馏提案', 'RUN-DEFER-2')
    const api = createApiState(root)
    const before = handleApi(api, 'GET', '/api/inbox').body as {
      queues: { inbox: number; distill: number; deferred: number }
      proposals: Array<{ id: string; queue: string }>
    }
    expect(before.queues).toEqual({ inbox: 1, distill: 1, deferred: 0 })

    const deferred = handleApi(api, 'POST', `/api/inbox/${distill}/defer`, { reason: '需要更多证据' })
    expect(deferred.status).toBe(200)
    const after = handleApi(api, 'GET', '/api/inbox').body as {
      queues: { inbox: number; distill: number; deferred: number }
      proposals: Array<{ id: string; queue: string; reviewState: string; deferReason: string }>
    }
    expect(after.queues).toEqual({ inbox: 1, distill: 0, deferred: 1 })
    expect(after.proposals.find((p) => p.id === distill)?.queue).toBe('deferred')
    expect(after.proposals.find((p) => p.id === distill)?.reviewState).toBe('deferred')
    expect(after.proposals.find((p) => p.id === distill)?.deferReason).toBe('需要更多证据')

    const deferredOnly = handleApi(api, 'GET', '/api/inbox', { queue: 'deferred' }).body as { proposals: Array<{ id: string }> }
    expect(deferredOnly.proposals.map((p) => p.id)).toEqual([distill])
    const distillQueue = handleApi(api, 'GET', '/api/distill/queue').body as { total: number; deferredTotal: number }
    expect(distillQueue.total).toBe(0)
    expect(distillQueue.deferredTotal).toBe(1)

    const reopened = handleApi(api, 'POST', `/api/inbox/${distill}/reopen`)
    expect(reopened.status).toBe(200)
    const restored = handleApi(api, 'GET', '/api/inbox').body as { queues: { distill: number; deferred: number } }
    expect(restored.queues.distill).toBe(1)
    expect(restored.queues.deferred).toBe(0)
    expect(active).toBeTruthy()
  })

  it('batch defer/reopen/reject endpoints drive the ordinary review batch bar', () => {
    const root = hub()
    const a = propose(root, '批量 A')
    const b = propose(root, '批量 B')
    const api = createApiState(root)
    const deferred = handleApi(api, 'POST', '/api/inbox/defer', { ids: [a, b], reason: '批量待确认' })
    expect(deferred.status).toBe(200)
    expect((deferred.body as { deferred: number }).deferred).toBe(2)
    const reopened = handleApi(api, 'POST', '/api/inbox/reopen', { ids: [a, b] })
    expect(reopened.status).toBe(200)
    expect((reopened.body as { reopened: number }).reopened).toBe(2)
    const rejected = handleApi(api, 'POST', '/api/inbox/reject', { ids: [a, b], note: '批量拒绝' })
    expect(rejected.status).toBe(200)
    expect((rejected.body as { rejected: number }).rejected).toBe(2)
    expect(listProposals(root)).toHaveLength(0)
  })

  it('CLI defer/reopen/list --deferred work', () => {
    const root = hub()
    const id = propose(root, 'CLI 待确认')
    expect(main(['inbox', 'defer', id, '--root', root, '--note', 'CLI 原因'])).toBe(0)
    expect(main(['inbox', 'list', '--deferred', '--root', root])).toBe(0)
    expect(isProposalDeferred(listProposals(root).find((p) => p.id === id)!)).toBe(true)
    expect(main(['inbox', 'reopen', id, '--root', root])).toBe(0)
    expect(isProposalDeferred(listProposals(root).find((p) => p.id === id)!)).toBe(false)
  })
})
