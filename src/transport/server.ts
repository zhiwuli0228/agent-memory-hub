import { unlinkSync, appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ErrorCode, HubError } from '../core/errors.js'
import { readHubConfig } from '../core/hub.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../core/ledger.js'
import { acquireLock, assertFencing, lockInfo, releaseLock } from '../core/lock.js'
import { commitKnowledge, commitProposal, createProposal, deferProposal, deprecateEntry, getEntry, hardDeleteEntry, isProposalDeferred, listEntries, listProposals, reopenProposal, restoreEntry } from '../core/store.js'
import {
  DISTILL_PROMPT_VERSION,
  cancelRepair,
  closeReviewedRuns,
  computeDistillStatus,  emptyRunCounts,
  failRunRecord,
  finishRunRecord,
  listRuns,
  listRepairs,
  pendingDistillByRun,
  readDistillConfig,
  readRun,
  requestRepair,
  rollbackDistill,
  startRunRecord,
  writeDistillConfig,
  writeRun,
  type DistillConfig,
  type DistillRun,
  type DistillRunCounts,
} from '../core/distill.js'
import { countLedgerEventsSince, readExtractState } from '../core/extract.js'
import { analyzeCurate } from '../core/curate.js'
import { federationStatus } from '../core/federation.js'
import { configureFederation } from '../core/federation-config.js'
import { isMemoryLayer, isMemoryRole, memoryLayer, memoryRole, roleForLayer } from '../core/layers.js'
import {
  addGroup,
  deleteRemote,
  listMaskedRemotes,
  readFederationRegistry,
  revealRemote,
  saveAutoSync,
  setActiveRemote,
  upsertRemote,
} from '../core/federation-registry.js'
import { pushBackupAsync, syncOnce } from '../core/federation-runner.js'
import { buildIndex, emptyMetrics, search, type SearchIndex, type SearchMetrics } from '../core/search.js'
import { getTencentKey, hasTencentKey, readTencentConfig, saveTencentConfig, setTencentKey } from '../core/tencent-config.js'
import { tencentLog, tencentPull, tencentPush, tencentPushAsync, tencentStatus, type TencentPushOptions } from '../core/tencent-sync.js'

/**
 * ADR-0022: intake-side twin detection (proposal title vs pending queue and
 * approved corpus). CJK-bigram jaccard on title+summary, calibrated threshold
 * from ADR-0017 (verbatim twins ~0.74). Returns the existing proposal/entry id
 * when the incoming title is a twin, null when genuinely new.
 */
function analyzeIntakeDuplicates(root: string, title: string, originId?: string): string | null {
  const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase()
  const incoming = norm(title)
  for (const p of listProposals(root)) {
    // Same originId = a REVISED push of the same local entry (ADR-0012
    // version bump) — not a twin; let it through to the upsert flow.
    if (originId !== undefined && p.frontmatter.extra['origin_id'] === originId) continue
    if (norm(p.frontmatter.title) === incoming) return p.id
  }
  for (const e of listEntries(root)) {
    if (originId !== undefined && e.frontmatter.id === originId) continue
    if (norm(e.frontmatter.title) === incoming) return e.frontmatter.id
  }
  return null
}
import { registerWorkspace, resolveWorkspace, type ResolvedWorkspace } from '../core/registry.js'
import { readJournal } from '../core/journal.js'
import { readLedger } from '../core/ledger.js'
import { autoCommit } from './autocommit.js'
import type { KnowledgeScope, KnowledgeType } from '../core/types.js'

/**
 * Serve panel HTTP API — pure request handler (createServer is a thin
 * adapter). The panel is a human channel (panel): approving from it carries
 * real approval, unlike memory_commit over MCP.
 *
 * Graded approval: decision / constraint / api-catalog entries shape future
 * behavior, so they must be approved individually; lower-risk types may be
 * approved in batches.
 */

/** Types whose approval must be one-by-one (they constrain future behavior). */
const INDIVIDUAL_TYPES: readonly KnowledgeType[] = ['decision', 'constraint', 'api-catalog']

export type ApprovalGrade = 'individual' | 'batch'

export function gradeFor(type: KnowledgeType): ApprovalGrade {
  return INDIVIDUAL_TYPES.includes(type) ? 'individual' : 'batch'
}

/** Parse a space-joined or YAML-list id field from frontmatter extra. */
function idList(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\s+/).map((id) => id.trim()).filter((id) => id !== '')
  if (Array.isArray(value)) return value.map(String).map((id) => id.trim()).filter((id) => id !== '')
  return []
}

/** Resolve `distilled_from` ids into the review card's source rows. */
function resolveSources(root: string, ids: string[]): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = []
  for (const id of ids) {
    try {
      const entry = getEntry(root, id)
      rows.push({
        id: entry.frontmatter.id,
        title: entry.frontmatter.title,
        type: entry.frontmatter.type,
        status: entry.frontmatter.status,
        version: entry.frontmatter.version,
        summary: entry.frontmatter.summary,
      })
    } catch {
      rows.push({ id, title: '(missing)', type: null, status: 'missing', version: null, summary: '' })
    }
  }
  return rows
}

/** One routable model the panel can pick for the distillation session. */
export interface DistillModelOption {
  provider: string
  providerName: string
  model: string
  modelName: string
  reasoningEfforts: Array<{ id: string; name: string }>
}

/**
 * Host-supplied capabilities for the distill tab. The standalone server has
 * none (the operator uses the external scheduler); the DSH adapter fills this
 * from `sessionController.modelCatalog()` / `agentPresets.list()` so the panel
 * can offer real choices instead of free-text guesses.
 */
export interface DistillCapabilities {
  models: DistillModelOption[]
  presets: string[]
  scheduleDriver: 'dsh' | 'external'
}

export interface ApiState {
  hubRoot: string
  workspace: ResolvedWorkspace
  index: SearchIndex
  metrics: SearchMetrics
  capabilities?: DistillCapabilities
  /** DSH adapter fills this: copy the hub and update the plugin config root. */
  migrateRoot?: (to: string) => {
    ok: boolean
    root?: string
    error?: string
    result?: unknown
    configUpdate?: 'pending' | 'done' | 'failed'
  }
}

export function createApiState(
  hubRoot: string,
  workspaceArg?: string,
  capabilities?: DistillCapabilities,
  migrateRoot?: ApiState['migrateRoot'],
): ApiState {
  const workspace = resolveWorkspace(process.cwd(), workspaceArg)
  const index = buildIndex(hubRoot, () => new Date().toISOString())
  return {
    hubRoot,
    workspace,
    index,
    metrics: emptyMetrics(index),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(migrateRoot !== undefined ? { migrateRoot } : {}),
  }
}

export interface ApiResponse {
  status: number
  body: unknown
}

function ok(body: unknown): ApiResponse {
  return { status: 200, body }
}

function bad(status: number, message: string, details?: unknown): ApiResponse {
  return { status, body: { error: message, details } }
}

function withWriteLock<T>(hubRoot: string, fn: () => T): T {
  const acquired = acquireLock(hubRoot)
  if (!acquired.ok) {
    throw new HubError(ErrorCode.E_READONLY, 'another writer holds the lease', { holder: acquired.holder })
  }
  const token = acquired.lock?.token ?? ''
  try {
    assertFencing(hubRoot, token)
    return fn()
  } finally {
    releaseLock(hubRoot, token)
  }
}

function commitOne(
  hubRoot: string,
  proposalId: string,
  note?: string,
  override = false,
  retireSources?: boolean,
  commitGit = true,
): {
  knowledgeId: string
  version: number
  superseded?: string
  derivedFrom?: string[]
  retiredSources?: string[]
  retireSkipped?: Array<{ id: string; status: string }>
  retireErrors?: Array<{ id: string; error: string }>
  retargetedReferences?: Array<{ id: string; fields: Array<{ field: string; before: string; after: string }> }>
  git: { committed: boolean; detail?: string }
} {
  const proposal = listProposals(hubRoot).find((p) => p.id === proposalId)
  if (proposal === undefined) {
    throw new HubError(ErrorCode.E_NOT_FOUND, `pending proposal not found: ${proposalId}`, { proposalId })
  }
  // One shared approval implementation for every surface (store.commitProposal):
  // origin_id upsert (central side) / supersedes re-extraction, both version-bump.
  // D06: a stale-base revision is isolated as a dispute unless the caller
  // explicitly overrides (the panel asks for confirmation first).
  const committed = commitProposal(
    hubRoot,
    proposal,
    { readSequences, writeSequences, appendLedger: (root, record) => appendLedger(ledgerPath(root), record) },
    { channel: 'panel', note, override, ...(retireSources !== undefined ? { retireSources } : {}) },
  )
  if ('disputed' in committed && committed.disputed) {
    throw new HubError(ErrorCode.E_CONFLICT, committed.reason, { hint: committed.hint, targetId: committed.targetId, baseVersion: committed.baseVersion, currentVersion: committed.currentVersion })
  }
  // One git commit per approval keeps history fine-grained, but a batch loop
  // must not spawn `git add`/`commit` three times per item: it runs inside the
  // host process and every spawnSync freezes the Web UI (the panel probe then
  // times out and the sidebar iframe unmounts). Batch callers pass
  // `commitGit=false` and commit once after the loop.
  const gitCommit = commitGit
    ? autoCommit(hubRoot, `approve: ${committed.knowledgeId}@v${committed.version} ${proposal.frontmatter.title}`)
    : { committed: false, detail: 'batched' }
  return {
    knowledgeId: committed.knowledgeId,
    version: committed.version,
    ...(committed.superseded !== undefined ? { superseded: committed.superseded } : {}),
    ...(committed.derivedFrom !== undefined ? { derivedFrom: committed.derivedFrom } : {}),
    ...(committed.retiredSources !== undefined ? { retiredSources: committed.retiredSources } : {}),
    ...(committed.retireSkipped !== undefined ? { retireSkipped: committed.retireSkipped } : {}),
    ...(committed.retireErrors !== undefined ? { retireErrors: committed.retireErrors } : {}),
    ...(committed.retargetedReferences !== undefined ? { retargetedReferences: committed.retargetedReferences } : {}),
    git: gitCommit,
  }
}

/** Route one API request. `body` is the parsed JSON body or undefined. */
export interface AuthContext {
  role: 'admin' | 'domain'
  domainId?: string
}

export function handleApi(state: ApiState, method: string, path: string, body?: Record<string, unknown>, auth?: AuthContext): ApiResponse {
  try {
    switch (`${method} ${path}`) {
      case 'GET /api/status':
        return ok({
          hubRoot: state.hubRoot,
          workspace: state.workspace,
          lock: lockInfo(state.hubRoot),
          metrics: state.metrics,
          acceptedCount: listEntries(state.hubRoot).length,
        })
      case 'GET /api/distill': {
        // ADR-0031: one call backs the whole 蒸馏 tab — schedule config, next
        // trigger, last run, run history and the two silent-failure signals.
        closeReviewedRuns(state.hubRoot)
        const pendingDistill = listProposals(state.hubRoot).filter((p) => p.frontmatter.extra['origin'] === 'distill' && !isProposalDeferred(p))
        const deferredDistill = listProposals(state.hubRoot).filter((p) => p.frontmatter.extra['origin'] === 'distill' && isProposalDeferred(p)).length
        const watermark = readExtractState(state.hubRoot).lastExtractedAt
        const status = computeDistillStatus(state.hubRoot, {
          queueDepth: pendingDistill.length,
          newEventCount: countLedgerEventsSince(state.hubRoot, watermark),
          repairPending: listRepairs(state.hubRoot, 'pending').length,
        })
        return ok({
          ...status,
          runs: listRuns(state.hubRoot, 20),
          promptVersion: DISTILL_PROMPT_VERSION,
          capabilities: state.capabilities ?? null,
          deferredDepth: deferredDistill,
          repairs: listRepairs(state.hubRoot, 'pending'),
        })
      }
      case 'GET /api/distill/curate': {
        // Lazy: the dedupe/merge pass is O(pending × entries) and must not run
        // on every panel poll. The panel calls this on demand ("整理预检").
        const config = readDistillConfig(state.hubRoot)
        const report = analyzeCurate(state.hubRoot, {
          duplicateThreshold: config.thresholds.duplicateSimilarity,
          mergeThreshold: config.thresholds.mergeSimilarity,
          agingDays: config.thresholds.agingDays,
        })
        return ok({
          generatedAt: report.generatedAt,
          thresholds: config.thresholds,
          proposalsAnalyzed: report.proposalsAnalyzed,
          entriesAnalyzed: report.entriesAnalyzed,
          duplicates: report.duplicates.slice(0, 50),
          merges: report.merges.slice(0, 50),
          aging: report.aging.slice(0, 50),
          counts: {
            duplicates: report.duplicates.length,
            merges: report.merges.length,
            aging: report.aging.length,
            fresh: report.fresh.length,
          },
        })
      }
      case 'POST /api/distill/config': {
        // Save the schedule from the panel. Config data, never a cron string.
        return withWriteLock(state.hubRoot, () => {
          const saved = writeDistillConfig(state.hubRoot, body?.['config'] ?? body ?? {})
          const status = computeDistillStatus(state.hubRoot)
          return ok({ ok: true, config: saved, nextAt: status.nextAt, due: status.due, reasons: status.reasons })
        })
      }
      case 'GET /api/distill/runs':
        return ok({ runs: listRuns(state.hubRoot, Number(body?.['limit']) || 20) })
      case 'POST /api/distill/run': {
        // Bookkeeping endpoints the skill calls around an extraction. The hub
        // deliberately does NOT run the model: the host does that, then reports
        // the outcome here so the run has an identity the reviewer can act on.
        return withWriteLock(state.hubRoot, () => {
          const action = String(body?.['action'] ?? '')
          const runId = String(body?.['runId'] ?? '')
          if (action === 'start') {
            if (runId === '') throw new HubError(ErrorCode.E_VALIDATION, 'runId is required', { action })
            const started = startRunRecord(state.hubRoot, {
              runId,
              ...(typeof body?.['trigger'] === 'string' ? { trigger: body['trigger'] } : {}),
              ...(typeof body?.['model'] === 'string' ? { model: body['model'] } : {}),
              ...(typeof body?.['promptVersion'] === 'string' ? { promptVersion: body['promptVersion'] } : {}),
              ...(typeof body?.['to'] === 'string' ? { to: body['to'] } : {}),
            })
            return ok({ ok: true, resumed: started.resumed, run: started.run })
          }
          if (runId === '') throw new HubError(ErrorCode.E_VALIDATION, 'runId is required', { action })
          if (action === 'finish') {
            const countsRaw = (typeof body?.['counts'] === 'object' && body['counts'] !== null ? body['counts'] : {}) as Record<string, unknown>
            const run = finishRunRecord(state.hubRoot, runId, {
              candidates: Number(countsRaw['candidates'] ?? 0) || 0,
              proposed: Number(countsRaw['proposed'] ?? 0) || 0,
              approved: Number(countsRaw['approved'] ?? 0) || 0,
              rejected: Number(countsRaw['rejected'] ?? 0) || 0,
              deferred: Number(countsRaw['deferred'] ?? 0) || 0,
              autoPromoted: Number(countsRaw['autoPromoted'] ?? 0) || 0,
            })
            return ok({ ok: true, run, watermarkAfter: run.watermarkAfter })
          }
          if (action === 'fail') {
            const run = failRunRecord(state.hubRoot, runId, typeof body?.['error'] === 'string' ? body['error'] : 'unspecified failure')
            return ok({ ok: true, run })
          }
          const existing = readRun(state.hubRoot, runId)
          if (existing === null) throw new HubError(ErrorCode.E_NOT_FOUND, `distill run not found: ${runId}`, { runId })
          throw new HubError(ErrorCode.E_VALIDATION, `unknown distill run action: ${action}`, { action })
        })
      }
      case 'GET /api/distill/queue': {
        // The second review queue: only distill-origin proposals, grouped by run.
        closeReviewedRuns(state.hubRoot)
        const all = listProposals(state.hubRoot).filter((p) => p.frontmatter.extra['origin'] === 'distill' && !isProposalDeferred(p))
        const deferredTotal = listProposals(state.hubRoot).filter((p) => p.frontmatter.extra['origin'] === 'distill' && isProposalDeferred(p)).length
        const grouped: Record<string, Array<Record<string, unknown>>> = {}
        for (const p of all) {
          const runId = typeof p.frontmatter.extra['origin_id'] === 'string' ? (p.frontmatter.extra['origin_id'] as string) : '(no-run)'
          const distilledFrom = idList(p.frontmatter.extra['distilled_from'])
          const item = {
            id: p.id,
            type: p.frontmatter.type,
            title: p.frontmatter.title,
            summary: p.frontmatter.summary,
            tags: p.frontmatter.tags,
            layer: memoryLayer(p.frontmatter),
            layerRole: memoryRole(p.frontmatter),
            grade: gradeFor(p.frontmatter.type),
            sourceRefs: typeof p.frontmatter.extra['source_refs'] === 'string' ? p.frontmatter.extra['source_refs'] : '',
            supersedes: typeof p.frontmatter.extra['supersedes'] === 'string' ? p.frontmatter.extra['supersedes'] : null,
            /** Entries this proposal distills; approval soft-retires them. */
            derivedFrom: resolveSources(state.hubRoot, distilledFrom),
            path: p.path,
          }
          ;(grouped[runId] ??= []).push(item)
        }
        const batches = Object.entries(grouped).map(([runId, items]) => ({ runId, items, run: readRun(state.hubRoot, runId) }))
        batches.sort((a, b) => ((a.run?.startedAt ?? '') < (b.run?.startedAt ?? '') ? 1 : -1))
        return ok({ total: all.length, deferredTotal, batches })
      }
      case 'POST /api/distill/repair': {
        // "This batch is not what we expected": reject its pending proposals,
        // roll back its approved entries, and enqueue a repair request. The
        // next run consumes the feedback as material; nothing is auto-approved.
        return withWriteLock(state.hubRoot, () => {
          const repair = requestRepair(state.hubRoot, {
            ...(typeof body?.['runId'] === 'string' ? { targetRunId: body['runId'] } : {}),
            ...(Array.isArray(body?.['proposalIds']) ? { proposalIds: (body['proposalIds'] as unknown[]).map(String) } : {}),
            feedback: String(body?.['feedback'] ?? ''),
            rejectPending: body?.['rejectPending'] !== false,
            rollbackApproved: body?.['rollbackApproved'] !== false,
          }, { appendLedger: (root, record) => appendLedger(ledgerPath(root), record) })
          state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
          state.metrics = emptyMetrics(state.index)
          return ok({ ok: true, repair })
        })
      }
      case 'GET /api/distill/repairs': {
        return ok({ repairs: listRepairs(state.hubRoot) })
      }
      case 'POST /api/distill/rollback': {
        // Undo source retirement for one distilled entry. Append-only: both
        // the restores and the rollback are ledgered, so it is auditable.
        const derivedId = String(body?.['derivedId'] ?? '')
        if (derivedId === '') return bad(400, 'derivedId is required (the distilled knowledge id)')
        return withWriteLock(state.hubRoot, () => {
          const result = rollbackDistill(state.hubRoot, derivedId, {
            deprecateDerived: body?.['deprecateDerived'] === true,
            ...(typeof body?.['reason'] === 'string' && body['reason'] !== '' ? { reason: body['reason'] } : {}),
          })
          state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
          state.metrics = emptyMetrics(state.index)
          return ok({ ok: true, ...result })
        })
      }
      case 'GET /api/host/root': {
        return ok({
          root: state.hubRoot,
          migrateSupported: typeof state.migrateRoot === 'function',
        })
      }
      case 'POST /api/host/root/migrate': {
        if (typeof state.migrateRoot !== 'function') {
          return bad(501, 'this panel is running standalone; use `memhub migrate --from <old> --to <new>` and update the host config')
        }
        const to = String(body?.['to'] ?? '').trim()
        if (to === '') return bad(400, 'to is required (new absolute hub root)')
        const result = state.migrateRoot(to)
        if (!result.ok) return bad(400, result.error ?? 'migration failed')
        return ok(result)
      }
      case 'GET /api/federation/status': {
        return ok(federationStatus(state.hubRoot))
      }
      case 'GET /api/federation/remotes': {
        const registry = readFederationRegistry(state.hubRoot)
        return ok({
          groups: registry.groups,
          remotes: listMaskedRemotes(state.hubRoot),
          active: registry.active,
          autoSync: registry.autoSync,
        })
      }
      case 'POST /api/federation/remotes': {
        const result = upsertRemote(state.hubRoot, {
          ...(typeof body?.['id'] === 'string' ? { id: body['id'] } : {}),
          name: String(body?.['name'] ?? ''),
          url: String(body?.['url'] ?? ''),
          role: String(body?.['role'] ?? 'backup') as 'central' | 'personal' | 'backup',
          group: String(body?.['group'] ?? 'team'),
          ...(typeof body?.['account'] === 'string' ? { account: body['account'] } : {}),
          ...(typeof body?.['secret'] === 'string' ? { secret: body['secret'] } : {}),
          ...(typeof body?.['sshKeyPath'] === 'string' ? { sshKeyPath: body['sshKeyPath'] } : {}),
        })
        if (!result.ok) return bad(400, result.error ?? 'remote save failed')
        return ok({ remote: result.remote, remotes: listMaskedRemotes(state.hubRoot) })
      }
      case 'POST /api/federation/groups': {
        const groups = addGroup(state.hubRoot, String(body?.['id'] ?? ''), String(body?.['name'] ?? ''))
        return ok({ groups })
      }
      case 'POST /api/federation/auto-sync': {
        const autoSync = saveAutoSync(state.hubRoot, {
          ...(typeof body?.['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(typeof body?.['intervalSeconds'] === 'number' ? { intervalSeconds: body['intervalSeconds'] } : {}),
          ...(typeof body?.['pushBackup'] === 'boolean' ? { pushBackup: body['pushBackup'] } : {}),
        })
        return ok({ autoSync })
      }
      case 'POST /api/federation/sync': {
        const result = syncOnce(state.hubRoot)
        state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
        state.metrics = emptyMetrics(state.index)
        return ok(result)
      }
      case 'POST /api/federation/config': {
        const centralUrl = typeof body?.['centralUrl'] === 'string' ? body['centralUrl'] : undefined
        const personalUrl = typeof body?.['personalUrl'] === 'string' ? body['personalUrl'] : undefined
        const centralWeb = typeof body?.['centralWeb'] === 'string' ? body['centralWeb'] : undefined
        const result = configureFederation(state.hubRoot, {
          ...(centralUrl !== undefined ? { centralUrl } : {}),
          ...(personalUrl !== undefined ? { personalUrl } : {}),
          ...(centralWeb !== undefined ? { centralWeb } : {}),
        })
        if (!result.ok) return bad(400, result.error ?? '配置失败')
        return ok(result)
      }
      case 'GET /api/inbox': {
        // ADR-0021: large-team triage — group by domain so each domain's
        // reviewer sees their slice; ?domain= narrows to one slice.
        // ADR-0031: `origin`/`origin_id`/`queue` are exposed so the panel can
        // split the instant inbox from the scheduled-distillation queue — the
        // two have different review contexts and must not share one list.
        const domainFilter = body?.['domain']
        const queueFilter = body?.['queue']
        const proposals = listProposals(state.hubRoot).map((p) => {
          const origin = typeof p.frontmatter.extra['origin'] === 'string' ? (p.frontmatter.extra['origin'] as string) : null
          const originId = typeof p.frontmatter.extra['origin_id'] === 'string' ? (p.frontmatter.extra['origin_id'] as string) : null
          const deferred = isProposalDeferred(p)
          return {
            id: p.id,
            type: p.frontmatter.type,
            title: p.frontmatter.title,
            summary: p.frontmatter.summary,
            tags: p.frontmatter.tags,
            layer: memoryLayer(p.frontmatter),
            layerRole: memoryRole(p.frontmatter),
            domain: p.frontmatter.scope.level === 'domain' ? p.frontmatter.scope.domainId : null,
            grade: gradeFor(p.frontmatter.type),
            path: p.path,
            origin,
            originId,
            reviewState: deferred ? 'deferred' : 'open',
            deferReason: typeof p.frontmatter.extra['defer_reason'] === 'string' ? (p.frontmatter.extra['defer_reason'] as string) : '',
            deferUntil: typeof p.frontmatter.extra['defer_until'] === 'string' ? (p.frontmatter.extra['defer_until'] as string) : null,
            sourceRefs: typeof p.frontmatter.extra['source_refs'] === 'string' ? (p.frontmatter.extra['source_refs'] as string) : '',
            queue: deferred ? 'deferred' : origin === 'distill' ? 'distill' : 'inbox',
          }
        })
        const byDomain = typeof domainFilter === 'string' && domainFilter !== '' ? proposals.filter((p) => p.domain === domainFilter) : proposals
        const filtered = queueFilter === 'distill' || queueFilter === 'inbox' || queueFilter === 'deferred'
          ? byDomain.filter((p) => p.queue === queueFilter)
          : byDomain
        const groups: Record<string, number> = {}
        for (const p of proposals) {
          const key = p.domain ?? '(no-domain)'
          groups[key] = (groups[key] ?? 0) + 1
        }
        const queues = { inbox: 0, distill: 0, deferred: 0 }
        for (const p of proposals) {
          if (p.queue === 'distill') queues.distill += 1
          else if (p.queue === 'deferred') queues.deferred += 1
          else queues.inbox += 1
        }
        return ok({ proposals: filtered, groups, total: proposals.length, queues })
      }
      case 'GET /api/search': {
        // ADR-0018 read side: remote consumers (WeKnora-style integrations,
        // other hosts, CI) search THIS hub in real time — no snapshot pull
        // required. Open by design; only writes are gated. ?workspace=all
        // (default) searches the whole shared hub; a concrete workspace id
        // narrows visibility to that project's scope.
        const query = String(body?.['q'] ?? body?.['query'] ?? '')
        if (query === '') return { status: 400, body: { error: 'missing ?q=' } }
        const detail = (body?.['detail'] === 'L0' || body?.['detail'] === 'L1' || body?.['detail'] === 'L2' ? body['detail'] : 'L1') as 'L0' | 'L1' | 'L2'
        const limitNum = Number(body?.['limit'])
        const wsRaw = body?.['workspace']
        const workspaceId = wsRaw === undefined || wsRaw === 'all' || wsRaw === '' ? undefined : String(wsRaw)
        // ADR-0019: the caller declares its access scope — a project and/or a
        // team domain. Visibility = global ∪ declared team ∪ declared project.
        const teamRaw = body?.['team']
        const teamId = teamRaw === undefined || teamRaw === '' ? undefined : String(teamRaw)
        const hits = search(state.index, query, {
          workspaceId,
          teamId,
          detail,
          limit: Number.isFinite(limitNum) && limitNum > 0 ? limitNum : undefined,
        })
        return ok({ query, workspace: workspaceId ?? (teamId !== undefined ? `team:${teamId}` : 'all'), hits })
      }
      case 'POST /api/propose': {
        // ADR-0012: remote hubs push their approved entries here as proposals —
        // this inbox IS the central review (approve = merge, reject = declined).
        // originId keeps the source hub's entry id so approval upserts in place.
        const type = body?.['type']
        const title = body?.['title']
        const summary = body?.['summary']
        const bodyText = body?.['body']
        if (typeof type !== 'string' || typeof title !== 'string' || typeof summary !== 'string' || typeof bodyText !== 'string') {
          return bad(400, 'propose requires type, title, summary, body')
        }
        // ADR-0019: the pushed entry's scope travels with it (team domains
        // especially). Validate the shape; fall back to the receiving hub's
        // project scope when absent/invalid.
        // ADR-0021: a domain token IS the pusher's team identity. The token
        // binds the proposal to that domain — explicit cross-domain pushes
        // are rejected, unset domains are stamped with the token's domain.
        // The admin key may push anywhere.
        if (auth?.role === 'domain') {
          const raw = body?.['scope'] as { level?: string; domainId?: string } | undefined
          if (raw?.level === 'domain' && raw.domainId !== auth.domainId) {
            return bad(403, `token is bound to domain ${auth.domainId} — cannot push into ${String(raw.domainId)}`)
          }
          if (raw?.level !== 'domain') body!['scope'] = { level: 'domain', domainId: auth.domainId }
        }
        const rawScope = body?.['scope'] as { level?: string; domainId?: string; workspaceId?: string } | undefined
        if (rawScope?.level === 'private') {
          // ADR-0020: private entries never leave their hub — reject, not rewrite.
          return bad(400, 'private entries never leave their hub (keep them local or change the scope)')
        }
        let scope: KnowledgeScope = { level: 'project', workspaceId: state.workspace.workspaceId }
        if (rawScope?.level === 'global') scope = { level: 'global' }
        else if (rawScope?.level === 'domain' && typeof rawScope.domainId === 'string' && rawScope.domainId !== '') scope = { level: 'domain', domainId: rawScope.domainId }
        else if (rawScope?.level === 'project' && typeof rawScope.workspaceId === 'string' && rawScope.workspaceId !== '') scope = { level: 'project', workspaceId: rawScope.workspaceId }
        // ADR-0022 inbox intake dedup: 150 people pushing daily batches WILL
        // record the same pitfall — a twin of an existing pending proposal or
        // approved entry is returned as `duplicate: true` (no new proposal),
        // so review bandwidth is spent on new knowledge only.
        const intake = analyzeIntakeDuplicates(state.hubRoot, title, typeof body?.['originId'] === 'string' ? body['originId'] : undefined)
        if (intake !== null) {
          return ok({ proposalId: intake, duplicate: true, nextStep: 'duplicate content — your push matched an existing proposal; nothing new to review' })
        }
        return withWriteLock(state.hubRoot, () => {
          const proposal = createProposal(
            state.hubRoot,
            {
              type: type as KnowledgeType,
              title,
              summary,
              scope,
              tags: Array.isArray(body?.['tags']) ? (body?.['tags'] as string[]).map(String) : [],
              body: bodyText,
              sourceRefs: Array.isArray(body?.['sourceRefs']) ? (body?.['sourceRefs'] as string[]).map(String) : [`remote:${new Date().toISOString()}`],
              supersedes: Array.isArray(body?.['supersedes']) ? (body?.['supersedes'] as string[]).map(String) : undefined,
              originId: typeof body?.['originId'] === 'string' ? body['originId'] : undefined,
              origin: typeof body?.['origin'] === 'string' ? body['origin'] : 'remote-hub',
              actor: 'remote',
            },
            { readSequences, writeSequences, appendLedger: (root, record) => appendLedger(ledgerPath(root), record) },
          )
          registerWorkspace(
            state.hubRoot,
            state.workspace,
            () => new Date().toISOString(),
            readHubConfig,
            (root, content) => {
              appendFileSync(join(root, 'hub.yaml'), content, 'utf8')
            },
          )
          state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
          state.metrics = emptyMetrics(state.index)
          return ok({ proposalId: proposal.id, nextStep: 'central review via inbox' })
        })
      }
      case 'POST /api/scenarios': {
        const title = String(body?.['title'] ?? '').trim()
        const summary = String(body?.['summary'] ?? '').trim()
        const bodyText = String(body?.['body'] ?? '').trim()
        const refs = Array.isArray(body?.['refs']) ? (body['refs'] as unknown[]).map(String) : []
        if (title === '' || summary === '' || refs.length === 0) return bad(400, 'scenario requires title, summary and refs')
        for (const ref of refs) {
          try { getEntry(state.hubRoot, ref) } catch { return bad(400, `scenario ref does not exist: ${ref}`) }
        }
        const rawScope = body?.['scope'] as { level?: string; domainId?: string; workspaceId?: string } | undefined
        const scope: KnowledgeScope = rawScope?.level === 'global'
          ? { level: 'global' }
          : rawScope?.level === 'domain' && typeof rawScope.domainId === 'string' && rawScope.domainId !== ''
            ? { level: 'domain', domainId: rawScope.domainId }
            : { level: 'project', workspaceId: state.workspace.workspaceId }
        return withWriteLock(state.hubRoot, () => {
          const proposal = createProposal(
            state.hubRoot,
            {
              type: 'knowledge',
              title,
              summary,
              scope,
              tags: Array.isArray(body?.['tags']) ? (body['tags'] as string[]).map(String) : [],
              body: bodyText === '' ? summary : bodyText,
              sourceRefs: refs,
              extra: {
                layer: 'L2',
                layer_role: 'scenario',
                scenario_trigger: String(body?.['trigger'] ?? ''),
                scenario_context: String(body?.['context'] ?? ''),
                scenario_outcome: String(body?.['outcome'] ?? ''),
                scenario_refs: refs.join(' '),
              },
              origin: 'panel-scenario',
              actor: 'panel',
            },
            { readSequences, writeSequences, appendLedger: (root, record) => appendLedger(ledgerPath(root), record) },
          )
          state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
          state.metrics = emptyMetrics(state.index)
          return ok({ proposalId: proposal.id, layer: 'L2', nextStep: 'human approval in the inbox' })
        })
      }
      case 'POST /api/core': {
        const title = String(body?.['title'] ?? '').trim()
        const summary = String(body?.['summary'] ?? '').trim()
        const bodyText = String(body?.['body'] ?? '').trim()
        const refs = Array.isArray(body?.['refs']) ? (body['refs'] as unknown[]).map(String) : []
        if (title === '' || summary === '' || refs.length === 0) return bad(400, 'core requires title, summary and refs')
        let l2Refs = 0
        for (const ref of refs) {
          try {
            const entry = getEntry(state.hubRoot, ref)
            if (memoryLayer(entry.frontmatter) === 'L2') l2Refs += 1
          } catch { return bad(400, `core ref does not exist: ${ref}`) }
        }
        if (refs.length < 2 || (l2Refs < 2 && refs.length < 3)) {
          return bad(400, 'L3 promotion requires at least 2 L2 scenarios, or at least 3 pieces of repeated evidence')
        }
        const rawScope = body?.['scope'] as { level?: string; domainId?: string; workspaceId?: string } | undefined
        const scope: KnowledgeScope = rawScope?.level === 'global'
          ? { level: 'global' }
          : rawScope?.level === 'domain' && typeof rawScope.domainId === 'string' && rawScope.domainId !== ''
            ? { level: 'domain', domainId: rawScope.domainId }
            : { level: 'project', workspaceId: state.workspace.workspaceId }
        return withWriteLock(state.hubRoot, () => {
          const proposal = createProposal(
            state.hubRoot,
            {
              type: 'decision',
              title,
              summary,
              scope,
              tags: Array.isArray(body?.['tags']) ? (body['tags'] as string[]).map(String) : [],
              body: bodyText === '' ? summary : bodyText,
              sourceRefs: refs,
              extra: {
                layer: 'L3',
                layer_role: 'core',
                core_principle: String(body?.['principle'] ?? ''),
                core_applies_to: String(body?.['appliesTo'] ?? ''),
                derived_from: refs.join(' '),
              },
              origin: 'panel-core',
              actor: 'panel',
            },
            { readSequences, writeSequences, appendLedger: (root, record) => appendLedger(ledgerPath(root), record) },
          )
          state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
          state.metrics = emptyMetrics(state.index)
          return ok({ proposalId: proposal.id, layer: 'L3', nextStep: 'human approval in the inbox' })
        })
      }
      case 'POST /api/search': {
        const query = String(body?.['query'] ?? '')
        if (query === '') return bad(400, 'query is required')
        const hits = search(state.index, query, {
          workspaceId: state.workspace.workspaceId,
          detail: 'L1',
          limit: typeof body?.['limit'] === 'number' ? body['limit'] : 10,
        })
        return ok({ hits })
      }
      case 'GET /api/entries': {
        const since = typeof body?.['since'] === 'string' ? body['since'] : undefined
        const all = listEntries(state.hubRoot, { includeSoftRemoved: true }).map((e) => ({
          id: e.frontmatter.id,
          version: e.frontmatter.version,
          type: e.frontmatter.type,
          status: e.frontmatter.status,
          title: e.frontmatter.title,
          summary: e.frontmatter.summary,
          scope: e.frontmatter.scope,
          tags: e.frontmatter.tags,
          layer: memoryLayer(e.frontmatter),
          layerRole: memoryRole(e.frontmatter),
          // Relationship edges for the topology graph: a distilled entry points
          // at its absorbed sources, an L2 scenario at its atoms, and a revised
          // entry at the version it supersedes.
          derivedFrom: idList(e.frontmatter.extra['derived_from']),
          scenarioRefs: idList(e.frontmatter.extra['scenario_refs']),
          supersedes: (() => {
            const raw = e.frontmatter.extra['supersedes']
            return typeof raw === 'string' && raw.trim() !== '' ? raw.trim().split(/\s+/)[0] : null
          })(),
          created: e.frontmatter.created,
          updated: e.frontmatter.updated,
          path: e.path,
        }))
        // ADR-0012: `since` enables incremental hub pull (updated > since).
        const entries = since === undefined ? all : all.filter((e) => (e.updated ?? '') > since)
        return ok({ entries, since: since ?? null, count: entries.length })
      }
      case 'GET /api/ledger': {
        const records = readLedger(ledgerPath(state.hubRoot))
        const limit = typeof body?.['limit'] === 'number' ? body['limit'] : 200
        return ok({ records: records.slice(-limit).reverse(), total: records.length })
      }
      case 'GET /api/journal': {
        const day = typeof body?.['day'] === 'string' ? body['day'] : undefined
        const entries = readJournal(state.hubRoot, day)
        return ok({ entries: entries.slice(-200).reverse() })
      }
      default:
        break
    }
    const approveMatch = /^\/api\/inbox\/([A-Za-z0-9-]+)\/approve$/.exec(path)
    if (approveMatch !== null && method === 'POST') {
      return approve(state, [approveMatch[1] ?? ''], body)
    }
    const batchMatch = /^\/api\/inbox\/approve$/.exec(path)
    if (batchMatch !== null && method === 'POST') {
      const ids = body?.['ids']
      if (!Array.isArray(ids) || ids.length === 0) return bad(400, 'ids array is required for batch approval')
      return approve(state, ids.map(String), body)
    }
    const rejectMatch = /^\/api\/inbox\/([A-Za-z0-9-]+)\/reject$/.exec(path)
    if (rejectMatch !== null && method === 'POST') {
      return reject(state, rejectMatch[1] ?? '', body)
    }
    const batchRejectMatch = /^\/api\/inbox\/reject$/.exec(path)
    if (batchRejectMatch !== null && method === 'POST') {
      // ADR-0031: the distill review queue rejects in batches (low-risk group),
      // same reject primitive as a single proposal — no second code path.
      const ids = body?.['ids']
      if (!Array.isArray(ids) || ids.length === 0) return bad(400, 'ids array is required for batch rejection')
      const rejected: string[] = []
      for (const id of ids.map(String)) {
        const r = reject(state, id, body)
        if (r.status === 200) rejected.push(id)
      }
      return ok({ rejected: rejected.length, ids: rejected })
    }
    const repairCancelMatch = /^\/api\/distill\/repairs\/([A-Za-z0-9-]+)\/cancel$/.exec(path)
    if (repairCancelMatch !== null && method === 'POST') {
      return withWriteLock(state.hubRoot, () => {
        const repair = cancelRepair(state.hubRoot, repairCancelMatch[1] ?? '')
        if (repair === null) return bad(404, 'repair request not found')
        return ok({ ok: true, repair })
      })
    }
    const deferMatch = /^\/api\/inbox\/([A-Za-z0-9-]+)\/defer$/.exec(path)
    if (deferMatch !== null && method === 'POST') {
      return deferByIds(state, [deferMatch[1] ?? ''], body)
    }
    const batchDeferMatch = /^\/api\/inbox\/defer$/.exec(path)
    if (batchDeferMatch !== null && method === 'POST') {
      const ids = body?.['ids']
      if (!Array.isArray(ids) || ids.length === 0) return bad(400, 'ids array is required for batch defer')
      return deferByIds(state, ids.map(String), body)
    }
    const reopenMatch = /^\/api\/inbox\/([A-Za-z0-9-]+)\/reopen$/.exec(path)
    if (reopenMatch !== null && method === 'POST') {
      return reopenByIds(state, [reopenMatch[1] ?? ''])
    }
    const batchReopenMatch = /^\/api\/inbox\/reopen$/.exec(path)
    if (batchReopenMatch !== null && method === 'POST') {
      const ids = body?.['ids']
      if (!Array.isArray(ids) || ids.length === 0) return bad(400, 'ids array is required for batch reopen')
      return reopenByIds(state, ids.map(String))
    }
    const entryMatch = /^\/api\/entries\/([A-Za-z0-9-]+)$/.exec(path)
    if (entryMatch !== null && method === 'GET') {
      const entry = getEntry(state.hubRoot, entryMatch[1] ?? '')
      return ok({
        frontmatter: entry.frontmatter,
        body: entry.body,
        path: entry.path,
        layer: memoryLayer(entry.frontmatter),
        layerRole: memoryRole(entry.frontmatter),
        scenario: {
          trigger: typeof entry.frontmatter.extra['scenario_trigger'] === 'string' ? entry.frontmatter.extra['scenario_trigger'] : '',
          context: typeof entry.frontmatter.extra['scenario_context'] === 'string' ? entry.frontmatter.extra['scenario_context'] : '',
          outcome: typeof entry.frontmatter.extra['scenario_outcome'] === 'string' ? entry.frontmatter.extra['scenario_outcome'] : '',
          refs: resolveSources(state.hubRoot, idList(entry.frontmatter.extra['scenario_refs'])),
        },
        core: {
          principle: typeof entry.frontmatter.extra['core_principle'] === 'string' ? entry.frontmatter.extra['core_principle'] : '',
          appliesTo: typeof entry.frontmatter.extra['core_applies_to'] === 'string' ? entry.frontmatter.extra['core_applies_to'] : '',
        },
        derivedFrom: resolveSources(state.hubRoot, idList(entry.frontmatter.extra['derived_from'])),
      })
    }
    const deprecateMatch = /^\/api\/entries\/([A-Za-z0-9-]+)\/deprecate$/.exec(path)
    if (deprecateMatch !== null && method === 'POST') {
      const reason = typeof body?.['reason'] === 'string' && body['reason'] !== '' ? body['reason'] : 'deprecated via panel'
      return withWriteLock(state.hubRoot, () => {
        deprecateEntry(state.hubRoot, deprecateMatch[1] ?? '', reason, {
          appendLedger: (root, record) => appendLedger(ledgerPath(root), record),
        })
        state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
        state.metrics = emptyMetrics(state.index)
        pushBackupAsync(state.hubRoot)
        tencentPushAsync(state.hubRoot)
        return ok({ deprecated: deprecateMatch[1] ?? '', reason, git: autoCommit(state.hubRoot, `deprecate: ${deprecateMatch[1]} (${reason})`) })
      })
    }
    const restoreMatch = /^\/api\/entries\/([A-Za-z0-9-]+)\/restore$/.exec(path)
    if (restoreMatch !== null && method === 'POST') {
      const reason = typeof body?.['reason'] === 'string' && body['reason'] !== '' ? body['reason'] : 'restored via panel'
      return withWriteLock(state.hubRoot, () => {
        restoreEntry(state.hubRoot, restoreMatch[1] ?? '', reason, {
          appendLedger: (root, record) => appendLedger(ledgerPath(root), record),
        })
        state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
        state.metrics = emptyMetrics(state.index)
        return ok({ restored: restoreMatch[1] ?? '', reason, git: autoCommit(state.hubRoot, `restore: ${restoreMatch[1]} (${reason})`) })
      })
    }
    const deleteMatch = /^\/api\/entries\/([A-Za-z0-9-]+)\/delete$/.exec(path)
    if (deleteMatch !== null && method === 'POST') {
      const reason = typeof body?.['reason'] === 'string' && body['reason'] !== '' ? body['reason'] : 'hard-deleted via panel'
      return withWriteLock(state.hubRoot, () => {
        hardDeleteEntry(state.hubRoot, deleteMatch[1] ?? '', reason, {
          appendLedger: (root, record) => appendLedger(ledgerPath(root), record),
        })
        state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
        state.metrics = emptyMetrics(state.index)
        return ok({ deleted: deleteMatch[1] ?? '', reason, git: autoCommit(state.hubRoot, `delete: ${deleteMatch[1]} (${reason})`) })
      })
    }
    const updateMatch = /^\/api\/entries\/([A-Za-z0-9-]+)\/update$/.exec(path)
    if (updateMatch !== null && method === 'POST') {
      const existing = getEntry(state.hubRoot, updateMatch[1] ?? '')
      const summary = typeof body?.['summary'] === 'string' && body['summary'] !== '' ? body['summary'] : existing.frontmatter.summary
      const nextBody = typeof body?.['body'] === 'string' ? body['body'] : existing.body
      const tags = Array.isArray(body?.['tags']) ? (body?.['tags'] as string[]).map(String) : existing.frontmatter.tags
      const requestedLayer = body?.['layer']
      if (requestedLayer !== undefined && !isMemoryLayer(requestedLayer)) return bad(400, 'layer must be L1, L2 or L3')
      const scenarioInput = body?.['scenario'] as Record<string, unknown> | undefined
      const coreInput = body?.['core'] as Record<string, unknown> | undefined
      const extraUpdates: Record<string, string> = {}
      if (scenarioInput !== undefined) {
        for (const key of ['trigger', 'context', 'outcome'] as const) {
          if (typeof scenarioInput[key] === 'string') extraUpdates[`scenario_${key}`] = scenarioInput[key] as string
        }
        if (scenarioInput['refs'] !== undefined) {
          const refs = idList(scenarioInput['refs'])
          for (const ref of refs) {
            try { getEntry(state.hubRoot, ref) } catch { return bad(400, `scenario.refs references an unknown entry: ${ref}`) }
          }
          extraUpdates['scenario_refs'] = refs.join(' ')
        }
      }
      if (coreInput !== undefined) {
        if (typeof coreInput['principle'] === 'string') extraUpdates['core_principle'] = coreInput['principle']
        if (typeof coreInput['appliesTo'] === 'string') extraUpdates['core_applies_to'] = coreInput['appliesTo']
        // derived_from is the L3 evidence chain (layer standard §3). Editors
        // fill it after the fact, so the update path must accept it too.
        if (coreInput['derivedFrom'] !== undefined) {
          const derived = idList(coreInput['derivedFrom'])
          for (const ref of derived) {
            try { getEntry(state.hubRoot, ref) } catch { return bad(400, `core.derivedFrom references an unknown entry: ${ref}`) }
          }
          extraUpdates['derived_from'] = derived.join(' ')
        }
      }
      if (requestedLayer !== undefined) {
        extraUpdates['layer'] = requestedLayer
        extraUpdates['layer_role'] = roleForLayer(requestedLayer)
      }
      return withWriteLock(state.hubRoot, () => {
        const updated = commitKnowledge(
          state.hubRoot,
          {
            id: existing.frontmatter.id,
            type: existing.frontmatter.type,
            title: existing.frontmatter.title,
            summary,
            scope: existing.frontmatter.scope,
            tags,
            body: nextBody,
            ...(Object.keys(extraUpdates).length > 0 ? { extra: extraUpdates } : {}),
            actor: 'panel',
          },
          { readSequences, writeSequences, appendLedger: (root, record) => appendLedger(ledgerPath(root), record) },
        )
        state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
        state.metrics = emptyMetrics(state.index)
        pushBackupAsync(state.hubRoot)
        tencentPushAsync(state.hubRoot)
        return ok({ updated: updated.id, version: updated.version, layer: requestedLayer ?? memoryLayer(existing.frontmatter), git: autoCommit(state.hubRoot, `update: ${updated.id}@v${updated.version}`) })
      })
    }
    const remoteRevealMatch = /^\/api\/federation\/remotes\/([A-Za-z0-9-]+)\/reveal$/.exec(path)
    if (remoteRevealMatch !== null && method === 'POST') {
      const revealed = revealRemote(state.hubRoot, remoteRevealMatch[1] ?? '')
      if (revealed === null) return bad(404, 'remote not found')
      return ok(revealed)
    }
    const remoteActiveMatch = /^\/api\/federation\/remotes\/([A-Za-z0-9-]+)\/active$/.exec(path)
    if (remoteActiveMatch !== null && method === 'POST') {
      const id = remoteActiveMatch[1] ?? ''
      const role = body?.['role'] === 'personal' ? 'personal' : 'central'
      const registry = readFederationRegistry(state.hubRoot)
      const remote = registry.remotes.find((r) => r.id === id)
      if (!remote) return bad(404, 'remote not found')
      const active = setActiveRemote(state.hubRoot, role, id)
      if (!active.ok) return bad(400, active.error ?? 'active failed')
      const applied = configureFederation(state.hubRoot, role === 'personal' ? { personalUrl: remote.url } : { centralUrl: remote.url })
      if (!applied.ok) return bad(400, applied.error ?? 'apply failed')
      return ok({ active: { role, id }, federation: applied.federation })
    }
    const remoteDeleteMatch = /^\/api\/federation\/remotes\/([A-Za-z0-9-]+)$/.exec(path)
    if (remoteDeleteMatch !== null && method === 'DELETE') {
      const deleted = deleteRemote(state.hubRoot, remoteDeleteMatch[1] ?? '')
      if (!deleted) return bad(404, 'remote not found')
      return ok({ deleted: remoteDeleteMatch[1] ?? '', remotes: listMaskedRemotes(state.hubRoot) })
    }
    return bad(404, `no route: ${method} ${path}`)
  } catch (error) {
    if (error instanceof HubError) {
      const map: Record<string, number> = {
        [ErrorCode.E_NOT_FOUND]: 404,
        [ErrorCode.E_VALIDATION]: 400,
        [ErrorCode.E_CONFLICT]: 409,
        [ErrorCode.E_READONLY]: 423,
        [ErrorCode.E_APPROVAL_REQUIRED]: 403,
        [ErrorCode.E_HUB_NOT_INITIALIZED]: 404,
      }
      return bad(map[error.code] ?? 500, error.message, error.details)
    }
    return bad(500, error instanceof Error ? error.message : String(error))
  }
}

function deferByIds(state: ApiState, ids: string[], body?: Record<string, unknown>): ApiResponse {
  const reason = typeof body?.['reason'] === 'string' && body['reason'] !== '' ? body['reason'] : '待确认（面板标记）'
  const until = typeof body?.['until'] === 'string' && body['until'] !== '' ? body['until'] : undefined
  return withWriteLock(state.hubRoot, () => {
    const results: Array<{ proposalId: string; deferred?: true; error?: string }> = []
    for (const id of ids) {
      try {
        deferProposal(state.hubRoot, id, reason, {
          appendLedger: (root, record) => appendLedger(ledgerPath(root), record),
        }, { ...(until !== undefined ? { until } : {}), actor: 'panel' })
        results.push({ proposalId: id, deferred: true })
      } catch (error) {
        results.push({ proposalId: id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const failed = results.filter((r) => r.error !== undefined)
    return { status: failed.length === 0 ? 200 : 207, body: { deferred: results.length - failed.length, results } }
  })
}

function reopenByIds(state: ApiState, ids: string[]): ApiResponse {
  return withWriteLock(state.hubRoot, () => {
    const results: Array<{ proposalId: string; reopened?: true; error?: string }> = []
    for (const id of ids) {
      try {
        reopenProposal(state.hubRoot, id, {
          appendLedger: (root, record) => appendLedger(ledgerPath(root), record),
        })
        results.push({ proposalId: id, reopened: true })
      } catch (error) {
        results.push({ proposalId: id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const failed = results.filter((r) => r.error !== undefined)
    return { status: failed.length === 0 ? 200 : 207, body: { reopened: results.length - failed.length, results } }
  })
}

function approve(state: ApiState, ids: string[], body?: Record<string, unknown>): ApiResponse {
  if (ids.length > 1) {
    // Graded approval: batch only when every id is a batch-grade type.
    const proposals = listProposals(state.hubRoot)
    const types = ids.map((id) => proposals.find((p) => p.id === id)?.frontmatter.type)
    if (types.some((t) => t === undefined)) return bad(404, 'unknown proposal id in batch')
    if (types.some((t) => gradeFor(t as KnowledgeType) === 'individual')) {
      return bad(403, 'decision/constraint/api-catalog must be approved individually (graded approval)', {
        individualTypes: INDIVIDUAL_TYPES,
      })
    }
  }
  const note = typeof body?.['note'] === 'string' ? body['note'] : undefined
  const override = body?.['override'] === true
  // ADR-0031 follow-up: approval retires the L1 sources by default; the panel
  // sends false when the reviewer unchecks the box.
  const retireSources = body?.['retireSources'] !== false
  // Batch approvals commit git once after the loop (see commitOne): a per-item
  // `git add -A` + commit is 3 spawnSync calls, and 10 items froze the host
  // for ~4.6s — long enough for the DSH sidebar probe to time out and unmount
  // the console iframe, which is the "approve → panel crashes" symptom.
  const batched = ids.length > 1
  return withWriteLock(state.hubRoot, () => {
    const results: Array<{
      proposalId: string
      knowledgeId?: string
      version?: number
      superseded?: string
      derivedFrom?: string[]
      retiredSources?: string[]
      retireSkipped?: Array<{ id: string; status: string }>
      retireErrors?: Array<{ id: string; error: string }>
      retargetedReferences?: Array<{ id: string; fields: Array<{ field: string; before: string; after: string }> }>
      git?: { committed: boolean; detail?: string }
      error?: string
    }> = []
    let firstError: HubError | null = null
    for (const id of ids) {
      try {
        const committed = commitOne(state.hubRoot, id, note, override, retireSources, !batched)
        results.push({
          proposalId: id,
          knowledgeId: committed.knowledgeId,
          version: committed.version,
          ...(committed.superseded !== undefined ? { superseded: committed.superseded } : {}),
          ...(committed.derivedFrom !== undefined ? { derivedFrom: committed.derivedFrom } : {}),
          ...(committed.retiredSources !== undefined ? { retiredSources: committed.retiredSources } : {}),
          ...(committed.retireSkipped !== undefined ? { retireSkipped: committed.retireSkipped } : {}),
          ...(committed.retireErrors !== undefined ? { retireErrors: committed.retireErrors } : {}),
          ...(committed.retargetedReferences !== undefined ? { retargetedReferences: committed.retargetedReferences } : {}),
          git: committed.git,
        })
      } catch (error) {
        if (error instanceof HubError && firstError === null) firstError = error
        results.push({ proposalId: id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    // Single-id approval surfaces the real status (404 for unknown id, etc.);
    // batches report partial success as 207.
    if (ids.length === 1 && firstError !== null) {
      return bad(httpStatusFor(firstError), firstError.message, firstError.details)
    }
    // One commit for the whole batch: same audit trail, O(1) git spawns.
    if (batched) {
      const committedRows = results.filter((r) => r.knowledgeId !== undefined && r.error === undefined)
      if (committedRows.length > 0) {
        const batchGit = autoCommit(state.hubRoot, `approve: batch of ${committedRows.length} proposals`)
        for (const row of committedRows) row.git = batchGit
      }
    }
    // Refresh the index so the panel search sees new entries.
    state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
    state.metrics = emptyMetrics(state.index)
    // A distillation batch is closed once none of its proposals are pending.
    closeReviewedRuns(state.hubRoot)
    // Approved entries land in knowledge/ (already committed: per entry for a
    // single approval, once per batch for a batch approval); fire the GitHub
    // backup push so the shared tier is fresh after review.
    pushBackupAsync(state.hubRoot)
    // ADR-0035: personal→私仓 / (admin) shared→公共仓 — best-effort, outbox 兜底.
    tencentPushAsync(state.hubRoot)
    const failed = results.some((r) => r.error !== undefined)
    return { status: failed ? 207 : 200, body: { results } }
  })
}

function httpStatusFor(error: HubError): number {
  const map: Record<string, number> = {
    [ErrorCode.E_NOT_FOUND]: 404,
    [ErrorCode.E_VALIDATION]: 400,
    [ErrorCode.E_CONFLICT]: 409,
    [ErrorCode.E_READONLY]: 423,
    [ErrorCode.E_APPROVAL_REQUIRED]: 403,
    [ErrorCode.E_HUB_NOT_INITIALIZED]: 404,
  }
  return map[error.code] ?? 500
}

function reject(state: ApiState, id: string, body?: Record<string, unknown>): ApiResponse {
  const proposal = listProposals(state.hubRoot).find((p) => p.id === id)
  if (proposal === undefined) return bad(404, `pending proposal not found: ${id}`)
  const note = typeof body?.['note'] === 'string' ? body['note'] : undefined
  appendLedger(ledgerPath(state.hubRoot), {
    type: 'proposal.rejected',
    proposalId: id,
    channel: 'panel',
    note,
    at: new Date().toISOString(),
  })
  unlinkSync(proposal.path)
  closeReviewedRuns(state.hubRoot)
  return ok({ rejected: id })
}

/**
 * ADR-0035 TencentDB data-plane routes. These are async (network calls), so
 * they are handled outside the synchronous `handleApi` switch — the HTTP
 * adapter awaits this handler for `/api/tencent/*` paths.
 */
export async function handleTencentRoute(
  state: ApiState,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<ApiResponse> {
  const root = state.hubRoot
  if (method === 'GET' && path === '/api/tencent/status') {
    return ok(await tencentStatus(root))
  }
  if (method === 'POST' && path === '/api/tencent/config') {
    if (typeof body?.['apiKey'] === 'string') setTencentKey(root, body['apiKey'])
    const config = saveTencentConfig(root, {
      ...(typeof body?.['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
      ...(typeof body?.['url'] === 'string' ? { url: body['url'] } : {}),
      ...(typeof body?.['serviceId'] === 'string' ? { serviceId: body['serviceId'] } : {}),
      ...(typeof body?.['userId'] === 'string' ? { userId: body['userId'] } : {}),
      ...(typeof body?.['teamId'] === 'string' ? { teamId: body['teamId'] } : {}),
      ...(typeof body?.['agentId'] === 'string' ? { agentId: body['agentId'] } : {}),
      ...(typeof body?.['admin'] === 'boolean' ? { admin: body['admin'] } : {}),
      ...(typeof body?.['pushPersonal'] === 'boolean' ? { pushPersonal: body['pushPersonal'] } : {}),
      ...(typeof body?.['pushTeam'] === 'boolean' ? { pushTeam: body['pushTeam'] } : {}),
      ...(typeof body?.['autoPush'] === 'boolean' ? { autoPush: body['autoPush'] } : {}),
    })
    return ok({ config: { ...config, apiKey: undefined }, hasKey: hasTencentKey(root) })
  }
  if (method === 'POST' && path === '/api/tencent/push') {
    const options: TencentPushOptions = { mode: 'manual' }
    if (body?.['target'] === 'private' || body?.['target'] === 'team' || body?.['target'] === 'all') options.target = body['target']
    const result = await tencentPush(root, options)
    return result.ok ? ok(result) : bad(400, result.error ?? 'tencent push failed', result)
  }
  if (method === 'GET' && path === '/api/tencent/log') {
    const rawLimit = body?.['limit']
    const limit = Number(rawLimit) > 0 ? Math.max(1, Math.min(100, Number(rawLimit))) : 20
    return ok({ records: tencentLog(root, limit) })
  }
  if (method === 'POST' && path === '/api/tencent/pull') {
    const result = await tencentPull(root)
    // Candidates land in pending/ — refresh the index so the panel sees them.
    state.index = buildIndex(state.hubRoot, () => new Date().toISOString())
    state.metrics = emptyMetrics(state.index)
    return result.ok ? ok(result) : bad(400, result.error ?? 'tencent pull failed', result)
  }
  return bad(404, `unknown tencent route: ${method} ${path}`)
}

// Re-export for the server adapter + CLI.
export { getEntry, listEntries, readLedger, readJournal, readHubConfig }
