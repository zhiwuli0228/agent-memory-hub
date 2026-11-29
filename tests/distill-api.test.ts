import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, createProposal, getEntry } from '../src/core/store.js'
import { createApiState, handleApi } from '../src/transport/server.js'
import type { LedgerRecord } from '../src/core/ledger.js'

function state() {
  const root = mkdtempSync(join(tmpdir(), 'amh-distill-api-'))
  initHub(root)
  return createApiState(root, undefined, {
    models: [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M', reasoningEfforts: [{ id: 'high', name: 'High' }] }],
    presets: ['standard'],
    scheduleDriver: 'dsh',
  })
}

describe('distill panel API (ADR-0031)', () => {
  it('round-trips model / scope / thresholds and exposes host capabilities', () => {
    const api = state()
    const before = handleApi(api, 'GET', '/api/distill')
    expect(before.status).toBe(200)
    const body = before.body as { config: { model: unknown; scope: { destination: string } }; capabilities: { models: unknown[] } }
    expect(body.config.model).toBeNull()
    expect(body.config.scope.destination).toBe('project')
    expect(body.capabilities.models).toHaveLength(1)

    const saved = handleApi(api, 'POST', '/api/distill/config', {
      config: {
        enabled: true,
        model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        scope: { destination: 'domain', domainId: 'team-a', types: ['decision'] },
        thresholds: { duplicateSimilarity: 0.81, minEvents: 2 },
      },
    })
    expect(saved.status).toBe(200)
    const after = handleApi(api, 'GET', '/api/distill').body as {
      config: { model: { model: string }; scope: { destination: string }; thresholds: { duplicateSimilarity: number; minEvents: number } }
      nextAt: string | null
    }
    expect(after.config.model.model).toBe('m')
    expect(after.config.scope.destination).toBe('domain')
    expect(after.config.thresholds.duplicateSimilarity).toBe(0.81)
    expect(after.config.thresholds.minEvents).toBe(2)
    expect(after.nextAt).not.toBeNull()
  })

  it('curate uses the saved thresholds and reports counts', () => {
    const api = state()
    handleApi(api, 'POST', '/api/distill/config', { config: { thresholds: { duplicateSimilarity: 0.9, agingDays: 7 } } })
    const response = handleApi(api, 'GET', '/api/distill/curate')
    expect(response.status).toBe(200)
    const body = response.body as { thresholds: { duplicateSimilarity: number; agingDays: number }; counts: Record<string, number> }
    expect(body.thresholds.duplicateSimilarity).toBe(0.9)
    expect(body.thresholds.agingDays).toBe(7)
    expect(typeof body.counts['duplicates']).toBe('number')
  })

  it('finish advances the watermark and a staged batch is not due again', () => {
    const api = state()
    handleApi(api, 'POST', '/api/distill/config', { config: { enabled: true, schedule: { mode: 'daily', at: '00:00', timezone: 'UTC' } } })
    const start = handleApi(api, 'POST', '/api/distill/run', { action: 'start', runId: 'RUN-API-1' }).body as { run: { window: { to: string }; model?: string } }
    const finish = handleApi(api, 'POST', '/api/distill/run', { action: 'finish', runId: 'RUN-API-1', counts: { proposed: 0 } }).body as {
      run: { status: string }
      watermarkAfter: string
    }
    expect(finish.run.status).toBe('staged')
    expect(finish.watermarkAfter).toBe(start.run.window.to)
    const after = handleApi(api, 'GET', '/api/distill').body as { due: boolean; lastRun: { id: string } }
    expect(after.lastRun.id).toBe('RUN-API-1')
    expect(after.due).toBe(false)
  })

  it('missing runId on start is a validation error', () => {
    const api = state()
    expect(handleApi(api, 'POST', '/api/distill/run', { action: 'start' }).status).toBe(400)
  })

  it('queue shows distilled sources; approval retires them; rollback restores', () => {
    const api = state()
    const helpers = {
      readSequences,
      writeSequences,
      appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
    }
    const source = commitKnowledge(api.hubRoot, {
      type: 'knowledge',
      title: '板端来源条目',
      summary: '被蒸馏的 L1',
      scope: { level: 'global' },
      tags: [],
      body: 'L1 正文',
      sourceRefs: ['note: source'],
      actor: 'human',
    }, helpers).id
    const proposal = createProposal(api.hubRoot, {
      type: 'knowledge',
      title: '板端蒸馏结果',
      summary: 'L2 结论',
      scope: { level: 'global' },
      tags: ['distill'],
      body: 'L2 正文',
      sourceRefs: ['note: derived'],
      distilledFrom: [source],
      origin: 'distill',
      originId: 'RUN-API-RETIRE',
    }, helpers)

    const queue = handleApi(api, 'GET', '/api/distill/queue').body as {
      batches: Array<{ items: Array<{ id: string; derivedFrom: Array<{ id: string; status: string }> }> }>
    }
    const item = queue.batches[0]?.items.find((i) => i.id === proposal.id)
    expect(item?.derivedFrom.map((s) => s.id)).toEqual([source])

    const approved = handleApi(api, 'POST', '/api/inbox/approve', { ids: [proposal.id], retireSources: true })
    expect(approved.status).toBe(200)
    const row = (approved.body as { results: Array<{ retiredSources?: string[]; knowledgeId: string }> }).results[0]
    expect(row?.retiredSources).toEqual([source])
    expect(getEntry(api.hubRoot, source).frontmatter.status).toBe('deprecated')

    const detail = handleApi(api, 'GET', `/api/entries/${row?.knowledgeId}`).body as {
      derivedFrom: Array<{ id: string; status: string }>
    }
    expect(detail.derivedFrom.map((s) => s.id)).toEqual([source])
    expect(detail.derivedFrom[0]?.status).toBe('deprecated')

    const rolled = handleApi(api, 'POST', '/api/distill/rollback', { derivedId: row?.knowledgeId })
    expect(rolled.status).toBe(200)
    expect((rolled.body as { restored: string[] }).restored).toEqual([source])
    expect(getEntry(api.hubRoot, source).frontmatter.status).toBe('accepted')
  })
})
