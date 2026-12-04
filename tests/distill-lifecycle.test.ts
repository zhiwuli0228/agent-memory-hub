import { mkdtempSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appendLedger, ledgerPath, type LedgerRecord } from '../src/core/ledger.js'
import { initHub } from '../src/core/hub.js'
import { createProposal, listProposals } from '../src/core/store.js'
import { readExtractState, writeExtractState } from '../src/core/extract.js'
import {
  DISTILL_PROMPT_VERSION,
  closeReviewedRuns,
  computeDistillStatus,
  defaultDistillConfig,
  emptyRunCounts,
  finishRunRecord,
  normalizeDistillConfig,
  onDistillConfigChanged,
  pendingDistillByRun,
  readDistillConfig,
  readRun,
  startRunRecord,
  writeDistillConfig,
  writeRun,
  type DistillRun,
} from '../src/core/distill.js'
import { runDistillAction } from '../src/transport/distill-tool.js'

function helpers() {
  return {
    readSequences: () => ({}),
    writeSequences: () => {},
    appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
  }
}

function freshHub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-distill-life-'))
  initHub(root)
  return root
}

function stagedRun(root: string, overrides: Partial<DistillRun> = {}): DistillRun {
  const run: DistillRun = {
    id: 'RUN-20261129-100000-abcd',
    status: 'staged',
    trigger: 'schedule',
    startedAt: '2026-11-29T10:00:00.000Z',
    finishedAt: '2026-11-29T10:05:00.000Z',
    promptVersion: DISTILL_PROMPT_VERSION,
    window: { from: '', to: '2026-11-29T10:00:00.000Z', maxHours: 72, maxEvents: 500 },
    counts: { ...emptyRunCounts(), candidates: 3, proposed: 2 },
    watermarkBefore: '',
    ...overrides,
  }
  return writeRun(root, run)
}

describe('distill config v2: model / scope / thresholds', () => {
  it('defaults are explicit and conservative', () => {
    const config = defaultDistillConfig()
    expect(config.model).toBeNull()
    expect(config.scope).toEqual({ types: [], includeTags: [], excludeTags: [], destination: 'project' })
    expect(config.thresholds.duplicateSimilarity).toBe(0.72)
    expect(config.thresholds.mergeSimilarity).toBeLessThan(config.thresholds.duplicateSimilarity)
    expect(config.thresholds.minEvidenceRefs).toBe(1)
  })

  it('model only exists when provider and model are both present; effort survives', () => {
    expect(normalizeDistillConfig({ model: { provider: 'p' } }).model).toBeNull()
    expect(normalizeDistillConfig({ model: { provider: ' p ', model: ' m ', reasoningEffort: ' high ' } }).model).toEqual({
      provider: 'p',
      model: 'm',
      reasoningEffort: 'high',
    })
  })

  it('clamps thresholds and enforces merge < duplicate', () => {
    const config = normalizeDistillConfig({
      thresholds: { duplicateSimilarity: 0.2, mergeSimilarity: 0.99, agingDays: 0, minEvidenceRefs: -1, minEvents: -3, queuePressure: 1 },
    })
    expect(config.thresholds.duplicateSimilarity).toBe(0.5)
    expect(config.thresholds.mergeSimilarity).toBeLessThan(0.5)
    expect(config.thresholds.agingDays).toBe(1)
    expect(config.thresholds.minEvidenceRefs).toBe(0)
    expect(config.thresholds.minEvents).toBe(0)
    expect(config.thresholds.queuePressure).toBe(5)
  })

  it('domain destination keeps a domainId and project drops it', () => {
    const domain = normalizeDistillConfig({ scope: { destination: 'domain', domainId: ' team-a ' } })
    expect(domain.scope).toMatchObject({ destination: 'domain', domainId: 'team-a' })
    const project = normalizeDistillConfig({ scope: { destination: 'project', domainId: 'team-a' } })
    expect(project.scope.domainId).toBeUndefined()
  })

  it('scope.types only keeps real knowledge types', () => {
    const config = normalizeDistillConfig({ scope: { types: ['decision', 'nonsense', ' process ', ''] } })
    expect(config.scope.types).toEqual(['decision', 'process'])
  })

  it('round-trips through records/distill/config.json and fires the change listener', () => {
    const root = freshHub()
    let notified = false
    const dispose = onDistillConfigChanged(() => { notified = true })
    writeDistillConfig(root, { model: { provider: 'p', model: 'm' }, thresholds: { minEvents: 3 } })
    dispose()
    const stored = readDistillConfig(root)
    expect(stored.model?.model).toBe('m')
    expect(stored.thresholds.minEvents).toBe(3)
    expect(notified).toBe(true)
  })
})

describe('run lifecycle: staged is a finished extraction, not an in-flight run', () => {
  it('finishRunRecord advances the extraction watermark to the material snapshot', () => {
    const root = freshHub()
    writeExtractState(root, '2026-11-01T00:00:00.000Z')
    startRunRecord(root, { runId: 'RUN-A', to: '2026-11-29T10:00:00.000Z' })
    const finished = finishRunRecord(root, 'RUN-A', { candidates: 4, proposed: 2 })
    expect(finished.status).toBe('staged')
    expect(finished.watermarkAfter).toBe('2026-11-29T10:00:00.000Z')
    expect(readExtractState(root).lastExtractedAt).toBe('2026-11-29T10:00:00.000Z')
  })

  it('a staged run counts as completed for due calculation (weekly schedule does not refire)', () => {
    const root = freshHub()
    writeDistillConfig(root, {
      enabled: true,
      schedule: { mode: 'daily', at: '09:00', timezone: 'UTC' },
      thresholds: { minEvents: 0 },
    })
    stagedRun(root, { startedAt: '2026-11-29T10:00:00.000Z' })
    const sameDay = computeDistillStatus(root, { now: new Date('2026-11-29T12:00:00.000Z'), newEventCount: 5 })
    expect(sameDay.due).toBe(false)
    expect(sameDay.reasons.join(' ')).toContain('本轮已完成')
    const nextDay = computeDistillStatus(root, { now: new Date('2026-11-30T12:00:00.000Z'), newEventCount: 5 })
    expect(nextDay.due).toBe(true)
  })

  it('a stale staged run no longer blocks the next occurrence', () => {
    const root = freshHub()
    writeDistillConfig(root, { enabled: true, schedule: { mode: 'daily', at: '09:00', timezone: 'UTC' } })
    // Finished 4 days ago: within maxCatchupDays, so the next occurrence wins.
    stagedRun(root, { startedAt: '2026-11-25T10:00:00.000Z' })
    const status = computeDistillStatus(root, { now: new Date('2026-11-29T12:00:00.000Z'), newEventCount: 5 })
    expect(status.inflight).toBeNull()
    expect(status.due).toBe(true)
  })

  it('quiet window: below thresholds.minEvents a scheduled run is not due', () => {
    const root = freshHub()
    writeDistillConfig(root, { enabled: true, thresholds: { minEvents: 5 }, schedule: { mode: 'daily', at: '09:00', timezone: 'UTC' } })
    const status = computeDistillStatus(root, { now: new Date('2026-11-29T12:00:00.000Z'), newEventCount: 2 })
    expect(status.due).toBe(false)
    expect(status.reasons.join(' ')).toContain('安静窗口')
  })

  it('interval mode anchors on the last run instead of always being due', () => {
    const root = freshHub()
    writeDistillConfig(root, { enabled: true, schedule: { mode: 'interval', timezone: 'UTC', intervalHours: 6 }, thresholds: { minEvents: 0 } })
    stagedRun(root, { startedAt: '2026-11-29T09:00:00.000Z' })
    const tooSoon = computeDistillStatus(root, { now: new Date('2026-11-29T12:00:00.000Z'), newEventCount: 5 })
    expect(tooSoon.due).toBe(false)
    expect(tooSoon.reasons.join(' ')).toContain('间隔未到')
    const later = computeDistillStatus(root, { now: new Date('2026-11-29T16:00:00.000Z'), newEventCount: 5 })
    expect(later.due).toBe(true)
  })

  it('zero-output streak counts finished batches, not only closed ones', () => {
    const root = freshHub()
    stagedRun(root, { id: 'RUN-ZERO', startedAt: '2026-11-29T10:00:00.000Z', counts: { ...emptyRunCounts(), proposed: 0 } })
    stagedRun(root, { id: 'RUN-OK', startedAt: '2026-11-28T10:00:00.000Z', counts: { ...emptyRunCounts(), proposed: 3 } })
    const status = computeDistillStatus(root)
    expect(status.zeroOutputStreak).toBe(1)
  })

  it('panel trial runs never affect due, inflight or the zero-output streak', () => {
    const root = freshHub()
    writeDistillConfig(root, { enabled: true, schedule: { mode: 'daily', at: '09:00', timezone: 'UTC' }, thresholds: { minEvents: 0 } })
    stagedRun(root, { id: 'RUN-TRIAL-X', trigger: 'trial', startedAt: '2026-11-29T10:00:00.000Z', counts: { ...emptyRunCounts(), proposed: 0 } })
    const status = computeDistillStatus(root, { now: new Date('2026-11-29T12:00:00.000Z'), newEventCount: 5 })
    expect(status.lastRun).toBeNull()
    expect(status.zeroOutputStreak).toBe(0)
    // No real run has served the 09:00 occurrence, so it is still due.
    expect(status.due).toBe(true)
  })

  it('closeReviewedRuns closes a batch once none of its proposals are pending', () => {
    const root = freshHub()
    const proposal = createProposal(root, {
      type: 'knowledge',
      title: '批次里的提案',
      summary: 's',
      scope: { level: 'global' },
      tags: [],
      body: 'x',
      sourceRefs: ['n'],
      origin: 'distill',
      originId: 'RUN-B',
    }, helpers())
    stagedRun(root, { id: 'RUN-B' })
    expect(pendingDistillByRun(root).get('RUN-B')).toBe(1)
    expect(closeReviewedRuns(root)).toBe(0)
    unlinkSync(proposal.path)
    expect(listProposals(root)).toHaveLength(0)
    expect(closeReviewedRuns(root)).toBe(1)
    expect(readRun(root, 'RUN-B')?.status).toBe('closed')
  })
})

describe('memory_distill tool actions share one implementation', () => {
  it('start → material → finish works without a CLI and advances the watermark', () => {
    const root = freshHub()
    writeDistillConfig(root, { enabled: true, thresholds: { minEvents: 0 } })
    appendLedger(ledgerPath(root), { ts: new Date(Date.now() - 60_000).toISOString(), action: 'propose', id: 'PRO-000001' })
    const started = runDistillAction(root, { action: 'start', trigger: 'manual' }) as { run: DistillRun }
    expect(started.run.id).toMatch(/^RUN-/)
    const material = runDistillAction(root, { action: 'material' }) as { ledgerEvents: unknown[]; instruction: string }
    expect(material.ledgerEvents.length).toBeGreaterThan(0)
    expect(material.instruction).toContain('memory_propose')
    const finished = runDistillAction(root, { action: 'finish', runId: started.run.id, counts: { candidates: 1, proposed: 1 } }) as {
      run: DistillRun
      watermarkAfter: string
    }
    expect(finished.run.status).toBe('staged')
    expect(readExtractState(root).lastExtractedAt).not.toBe('')
    const due = runDistillAction(root, { action: 'due' }) as { due: boolean }
    expect(typeof due.due).toBe('boolean')
  })

  it('material is bounded by maxHours and maxEvents', () => {
    const root = freshHub()
    writeDistillConfig(root, { window: { maxHours: 1, maxEvents: 2 } })
    for (let i = 0; i < 5; i += 1) {
      appendLedger(ledgerPath(root), { ts: new Date(Date.now() - i * 60_000).toISOString(), action: 'propose', id: `PRO-${i}` })
    }
    const material = runDistillAction(root, { action: 'material' }) as { ledgerEvents: unknown[]; truncated: boolean }
    expect(material.ledgerEvents.length).toBeLessThanOrEqual(2)
    expect(material.truncated).toBe(true)
  })

  it('rejects an unknown action loudly', () => {
    const root = freshHub()
    expect(() => runDistillAction(root, { action: 'nonsense' })).toThrow(/unknown memory_distill action/)
  })
})
