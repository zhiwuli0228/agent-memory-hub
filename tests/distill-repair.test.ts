import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, commitProposal, createProposal, getEntry, listProposals } from '../src/core/store.js'
import {
  cancelRepair,
  computeDistillStatus,
  finishRunRecord,
  listRepairs,
  readRepair,
  requestRepair,
  startRunRecord,
  writeDistillConfig,
} from '../src/core/distill.js'
import { buildExtractionMaterial } from '../src/core/extract.js'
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

function h(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-repair-'))
  initHub(root)
  return root
}

function sourceEntry(root: string): string {
  return commitKnowledge(root, {
    type: 'knowledge',
    title: '修复来源 L1',
    summary: '被蒸馏的来源',
    scope: { level: 'global' },
    tags: [],
    body: 'L1',
    sourceRefs: ['note: source'],
    actor: 'human',
  }, helpers()).id
}

function proposal(root: string, title: string, runId: string, sources: string[] = []) {
  return createProposal(root, {
    type: 'knowledge',
    title,
    summary: `${title} 摘要`,
    scope: { level: 'global' },
    tags: ['repair-test'],
    body: 'body',
    sourceRefs: ['note: n'],
    ...(sources.length > 0 ? { distilledFrom: sources } : {}),
    origin: 'distill',
    originId: runId,
  }, helpers())
}

describe('automatic repair request ("this batch is not what we expected")', () => {
  it('rejects pending, rolls back approved entries, restores sources, writes a repair request', () => {
    const root = h()
    const source = sourceEntry(root)
    const a = proposal(root, '错误提案 A', 'RUN-REP-1', [source])
    const b = proposal(root, '错误提案 B', 'RUN-REP-1')
    const committed = commitProposal(root, listProposals(root).find((p) => p.id === a.id)!, helpers(), { retireSources: true })
    if ('disputed' in committed && committed.disputed) throw new Error('unexpected dispute')
    expect(getEntry(root, source).frontmatter.status).toBe('deprecated')

    const repair = requestRepair(root, { targetRunId: 'RUN-REP-1', feedback: '范围错了，应该按项目而不是全局' }, helpers())
    expect(repair.status).toBe('pending')
    expect(repair.rejectedProposalIds).toContain(b.id)
    expect(repair.rejectedProposals.map((p) => p.id)).toContain(b.id)
    expect(repair.rejectedProposals.find((p) => p.id === b.id)?.title).toBe('错误提案 B')
    expect(repair.rolledBackIds).toContain(committed.knowledgeId)
    expect(listProposals(root)).toHaveLength(0)
    expect(getEntry(root, source).frontmatter.status).toBe('accepted')
    expect(getEntry(root, committed.knowledgeId).frontmatter.status).toBe('deprecated')
    expect(listRepairs(root, 'pending')).toHaveLength(1)
    const ledger = readLedger(ledgerPath(root)) as Array<Record<string, unknown>>
    expect(ledger.some((r) => r['type'] === 'proposal.rejected' && r['originId'] === 'RUN-REP-1')).toBe(true)
    expect(ledger.some((r) => r['type'] === 'knowledge.retired_by_distill')).toBe(true)
    expect(ledger.some((r) => r['type'] === 'knowledge.distill.rolled_back')).toBe(true)
  })

  it('a pending repair makes due=true even when the schedule is disabled', () => {
    const root = h()
    writeDistillConfig(root, { enabled: false })
    requestRepair(root, { targetRunId: 'RUN-REP-2', feedback: '不是预期数据' }, helpers())
    const status = computeDistillStatus(root, { repairPending: listRepairs(root, 'pending').length })
    expect(status.due).toBe(true)
    expect(status.repairPending).toBe(1)
    expect(status.reasons.join(' ')).toContain('待修复批次')
  })

  it('start links the repair, material carries the feedback, finish consumes it', () => {
    const root = h()
    const repair = requestRepair(root, { targetRunId: 'RUN-REP-3', feedback: '请按项目范围重做' }, helpers())
    const started = startRunRecord(root, { trigger: 'repair' })
    expect(started.run.repairId).toBe(repair.id)
    expect(started.run.repairOf).toBe('RUN-REP-3')
    expect(started.run.repairFeedback).toBe('请按项目范围重做')
    const material = buildExtractionMaterial(root, undefined, {
      repair: listRepairs(root, 'pending').map((r) => ({
        id: r.id,
        targetRunId: r.targetRunId,
        feedback: r.feedback,
        rejectedProposalIds: r.rejectedProposalIds,
        rolledBackIds: r.rolledBackIds,
        createdAt: r.createdAt,
      })),
    })
    expect(material.repair).toHaveLength(1)
    expect(material.repair[0]?.feedback).toBe('请按项目范围重做')
    expect(material.instruction).toContain('REPAIR')
    finishRunRecord(root, started.run.id, { proposed: 1 })
    expect(readRepair(root, repair.id)?.status).toBe('consumed')
    expect(readRepair(root, repair.id)?.consumedByRunId).toBe(started.run.id)
  })

  it('cancelled repair is not picked up by a new run', () => {
    const root = h()
    const repair = requestRepair(root, { targetRunId: 'RUN-REP-5', feedback: 'cancel test' }, helpers())
    expect(cancelRepair(root, repair.id)?.status).toBe('cancelled')
    const started = startRunRecord(root, { trigger: 'manual' })
    expect(started.run.repairId).toBeUndefined()
    expect(listRepairs(root, 'pending')).toHaveLength(0)
  })

  it('CLI distill repair enqueues a request without touching proposals', () => {
    const root = h()
    expect(main(['distill', 'repair', '--run', 'RUN-CLI-1', '--feedback', '不是预期数据', '--no-reject-pending', '--no-rollback-approved', '--root', root])).toBe(0)
    const repairs = listRepairs(root, 'pending')
    expect(repairs).toHaveLength(1)
    expect(repairs[0]?.targetRunId).toBe('RUN-CLI-1')
    expect(repairs[0]?.feedback).toBe('不是预期数据')
  })

  it('API creates a repair request and exposes it in /api/distill', () => {    const root = h()
    writeDistillConfig(root, { enabled: false })
    const api = createApiState(root)
    const created = handleApi(api, 'POST', '/api/distill/repair', {
      runId: 'RUN-REP-4',
      feedback: '这不是我要的数据',
      rejectPending: false,
      rollbackApproved: false,
    })
    expect(created.status).toBe(200)
    const repair = (created.body as { repair: { id: string; status: string } }).repair
    expect(repair.status).toBe('pending')
    const status = handleApi(api, 'GET', '/api/distill').body as {
      repairPending: number
      due: boolean
      repairs: Array<{ id: string; feedback: string }>
    }
    expect(status.repairPending).toBe(1)
    expect(status.due).toBe(true)
    expect(status.repairs[0]?.id).toBe(repair.id)
    expect(status.repairs[0]?.feedback).toBe('这不是我要的数据')
    const list = handleApi(api, 'GET', '/api/distill/repairs').body as { repairs: unknown[] }
    expect(list.repairs).toHaveLength(1)
  })
})
