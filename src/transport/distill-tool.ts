import { ErrorCode, HubError } from '../core/errors.js'
import { acquireLock, assertFencing, releaseLock } from '../core/lock.js'
import { analyzeCurate } from '../core/curate.js'
import { buildExtractionMaterial, countLedgerEventsSince, readExtractState } from '../core/extract.js'
import { ledgerPath, readLedger } from '../core/ledger.js'
import {
  closeReviewedRuns,
  computeDistillStatus,
  failRunRecord,
  finishRunRecord,
  listRuns,
  listRepairs,
  pendingDistillByRun,
  readDistillConfig,
  readRun,
  startRunRecord,
} from '../core/distill.js'
import { listProposals } from '../core/store.js'
import { isProposalDeferred } from '../core/store.js'

/**
 * One shared implementation of the `memory_distill` tool actions.
 *
 * Both the DSH host adapter and the MCP transport forward here so a scheduled
 * session can run the whole extract/curate/distill loop without a shell: the
 * hub root is not guaranteed to contain the CLI, and cross-host agents cannot
 * assume `memhub` is on PATH. The CLI keeps its own presentation layer; the
 * semantics live in `core/distill.ts` / `core/extract.ts` and are shared.
 */

export type DistillToolAction =
  | 'status'
  | 'due'
  | 'start'
  | 'material'
  | 'curate'
  | 'finish'
  | 'fail'
  | 'queue'
  | 'config'

function withLock<T>(root: string, fn: () => T): T {
  const acquired = acquireLock(root)
  if (!acquired.ok) {
    throw new HubError(ErrorCode.E_READONLY, 'another writer holds the lease', { holder: acquired.holder })
  }
  const token = acquired.lock?.token ?? ''
  try {
    assertFencing(root, token)
    return fn()
  } finally {
    releaseLock(root, token)
  }
}

function queueItems(root: string): Array<Record<string, unknown>> {
  return listProposals(root)
    .filter((p) => p.frontmatter.extra['origin'] === 'distill' && !isProposalDeferred(p))
    .map((p) => ({
      id: p.id,
      type: p.frontmatter.type,
      title: p.frontmatter.title,
      summary: p.frontmatter.summary,
      runId: typeof p.frontmatter.extra['origin_id'] === 'string' ? p.frontmatter.extra['origin_id'] : null,
      sourceRefs: typeof p.frontmatter.extra['source_refs'] === 'string' ? p.frontmatter.extra['source_refs'] : '',
      supersedes: typeof p.frontmatter.extra['supersedes'] === 'string' ? p.frontmatter.extra['supersedes'] : null,
    }))
}

function statusPayload(root: string): Record<string, unknown> {
  closeReviewedRuns(root)
  const queue = queueItems(root)
  const deferred = listProposals(root)
    .filter((p) => p.frontmatter.extra['origin'] === 'distill' && isProposalDeferred(p))
    .map((p) => ({
      id: p.id,
      title: p.frontmatter.title,
      reason: typeof p.frontmatter.extra['defer_reason'] === 'string' ? p.frontmatter.extra['defer_reason'] : '',
      until: typeof p.frontmatter.extra['defer_until'] === 'string' ? p.frontmatter.extra['defer_until'] : null,
    }))
  const watermark = readExtractState(root).lastExtractedAt
  const status = computeDistillStatus(root, {
    queueDepth: queue.length,
    newEventCount: countLedgerEventsSince(root, watermark),
    repairPending: listRepairs(root, 'pending').length,
  })
  return { ...status, queue, deferred, deferredDepth: deferred.length, repairs: listRepairs(root, 'pending') }
}

function groups(root: string): Array<Record<string, unknown>> {
  closeReviewedRuns(root)
  const items = queueItems(root)
  const grouped: Record<string, Array<Record<string, unknown>>> = {}
  for (const item of items) {
    const key = typeof item['runId'] === 'string' ? (item['runId'] as string) : '(no-run)'
    ;(grouped[key] ??= []).push(item)
  }
  return Object.entries(grouped).map(([runId, list]) => ({ runId, items: list, run: readRun(root, runId) }))
}

export function runDistillAction(root: string, args: Record<string, unknown>): unknown {
  const action = String(args['action'] ?? 'status') as DistillToolAction
  if (action === 'status') return statusPayload(root)
  if (action === 'due') {
    const status = statusPayload(root)
    return { due: status['due'], nextAt: status['nextAt'], reasons: status['reasons'], zeroOutputStreak: status['zeroOutputStreak'] }
  }
  if (action === 'config') return readDistillConfig(root)
  if (action === 'queue') {
    const items = queueItems(root)
    return { total: items.length, batches: groups(root), runs: listRuns(root, 20) }
  }
  if (action === 'material') {
    const config = readDistillConfig(root)
    const extra = [
      `scope: destination=${config.scope.destination}${config.scope.domainId !== undefined ? ` (${config.scope.domainId})` : ''}`,
      config.scope.types.length > 0 ? `types=${config.scope.types.join(',')}` : 'types=all',
      config.scope.includeTags.length > 0 ? `includeTags=${config.scope.includeTags.join(',')}` : '',
      config.scope.excludeTags.length > 0 ? `excludeTags=${config.scope.excludeTags.join(',')}` : '',
      `maxCandidates=${config.batch.maxCandidates}`,
      `minEvidenceRefs=${config.thresholds.minEvidenceRefs}`,
    ].filter((s) => s !== '').join('; ')
    const material = buildExtractionMaterial(root, typeof args['since'] === 'string' ? args['since'] : undefined, {
      maxHours: config.window.maxHours,
      maxEvents: config.window.maxEvents,
      instructionExtra: extra,
      repair: listRepairs(root, 'pending').map((repair) => ({
        id: repair.id,
        targetRunId: repair.targetRunId,
        feedback: repair.feedback,
        rejectedProposalIds: repair.rejectedProposalIds,
        rejectedProposals: repair.rejectedProposals ?? [],
        rolledBackIds: repair.rolledBackIds,
        createdAt: repair.createdAt,
      })),
    })
    // Surface the entry↔entry merge worklist together with the material, so a
    // distillation model can merge similar stored knowledge without a second
    // call. Approval of a merged proposal retires every distilledFrom source.
    const curate = analyzeCurate(root, {
      duplicateThreshold: config.thresholds.duplicateSimilarity,
      mergeThreshold: config.thresholds.mergeSimilarity,
      agingDays: config.thresholds.agingDays,
    })
    // The model should not re-propose recently rejected titles/conclusions.
    const recentRejected = readLedger(ledgerPath(root))
      .filter((record) => record['type'] === 'proposal.rejected')
      .slice(-20)
      .map((record) => ({
        proposalId: typeof record['proposalId'] === 'string' ? record['proposalId'] : '',
        note: typeof record['note'] === 'string' ? record['note'] : '',
        at: typeof record['at'] === 'string' ? record['at'] : '',
      }))
    return { ...material, entryMergeGroups: curate.entryMerges.slice(0, 50), recentRejected }
  }
  if (action === 'curate') {
    const config = readDistillConfig(root)
    const report = analyzeCurate(root, {
      duplicateThreshold: config.thresholds.duplicateSimilarity,
      mergeThreshold: config.thresholds.mergeSimilarity,
      agingDays: config.thresholds.agingDays,
    })
    return {
      generatedAt: report.generatedAt,
      thresholds: config.thresholds,
      proposalsAnalyzed: report.proposalsAnalyzed,
      entriesAnalyzed: report.entriesAnalyzed,
      counts: {
        duplicates: report.duplicates.length,
        merges: report.merges.length,
        entryMerges: report.entryMerges.length,
        aging: report.aging.length,
        fresh: report.fresh.length,
      },
      entryMergeThreshold: report.entryMergeThreshold,
      entryMerges: report.entryMerges.slice(0, 50),
      rows: {
        duplicates: report.duplicates.slice(0, 50),
        merges: report.merges.slice(0, 50),
        aging: report.aging.slice(0, 50),
      },
    }
  }
  if (action === 'start') {
    return withLock(root, () => {
      const started = startRunRecord(root, {
        ...(typeof args['runId'] === 'string' && args['runId'] !== '' ? { runId: args['runId'] } : {}),
        ...(typeof args['trigger'] === 'string' ? { trigger: args['trigger'] } : {}),
        ...(typeof args['model'] === 'string' ? { model: args['model'] } : {}),
        ...(typeof args['promptVersion'] === 'string' ? { promptVersion: args['promptVersion'] } : {}),
        ...(typeof args['repairId'] === 'string' && args['repairId'] !== '' ? { repairId: args['repairId'] } : {}),
      })
      return { ok: true, resumed: started.resumed, run: started.run }
    })
  }
  if (action === 'finish') {
    return withLock(root, () => {
      const runId = String(args['runId'] ?? '')
      if (runId === '') throw new HubError(ErrorCode.E_VALIDATION, 'finish requires runId')
      const raw = (typeof args['counts'] === 'object' && args['counts'] !== null ? args['counts'] : {}) as Record<string, unknown>
      const count = (key: string): number => {
        const n = Number(raw[key] ?? 0)
        return Number.isFinite(n) && n > 0 ? n : 0
      }
      const run = finishRunRecord(root, runId, {
        candidates: count('candidates'),
        proposed: count('proposed'),
        approved: count('approved'),
        rejected: count('rejected'),
        deferred: count('deferred'),
        autoPromoted: count('autoPromoted'),
      })
      return { ok: true, run, watermarkAfter: run.watermarkAfter }
    })
  }
  if (action === 'fail') {
    return withLock(root, () => {
      const runId = String(args['runId'] ?? '')
      if (runId === '') throw new HubError(ErrorCode.E_VALIDATION, 'fail requires runId')
      return { ok: true, run: failRunRecord(root, runId, String(args['error'] ?? 'unspecified failure')) }
    })
  }
  throw new HubError(ErrorCode.E_VALIDATION, `unknown memory_distill action: ${String(action)}`, { action })
}

/** Number of pending distill proposals per run id (exposed for schedules). */
export function distillQueueDepth(root: string): number {
  let depth = 0
  for (const count of pendingDistillByRun(root).values()) depth += count
  return depth
}
