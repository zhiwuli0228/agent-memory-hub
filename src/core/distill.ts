import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { ErrorCode, HubError } from './errors.js'
import { readExtractState, writeExtractState } from './extract.js'
import { appendLedger, ledgerPath, readLedger } from './ledger.js'
import type { LedgerRecord } from './ledger.js'
import { deprecateEntry, getEntry, isProposalDeferred, listEntries, listProposals, rejectProposal, restoreEntry, retargetReferences } from './store.js'

/**
 * Scheduled distillation: configuration + run records (ADR-0031).
 *
 * The hub never owns a model. Distillation is therefore split in two halves:
 *
 *   hub side (this module) — WHERE the schedule lives, WHEN it is next due,
 *     WHICH window an extraction covers, and WHAT each run produced. All of
 *     it is plain JSON under `records/distill/` (machine-local state, already
 *     gitignored).
 *   host side (skill) — the actual LLM distilling, driven by any scheduler
 *     (ADR-0011 stayed trigger-agnostic).
 *
 * Design constraints taken from the research reports:
 *   - the schedule is CONFIG DATA, never a cron string the UI has to parse
 *     (research-distill-practice §10.1)
 *   - a run has its own identity, so "this batch" can be reviewed, re-run and
 *     rolled back as a unit (research-distill-frameworks §9)
 *   - `autoPromote` defaults to false: the human gate is not bypassed unless
 *     the operator explicitly opts in
 */

export const DISTILL_DIR = 'distill'
export const DISTILL_CONFIG_FILE = 'config.json'

export type DistillMode = 'daily' | 'weekly' | 'interval'
export type MissedPolicy = 'merge' | 'skip'
export type ConcurrencyPolicy = 'forbid' | 'replace'

export interface DistillSchedule {
  mode: DistillMode
  /** Weekly only: ISO weekday names, e.g. ['MO','WE']. */
  days?: string[]
  /** Daily/weekly: local wall-clock time 'HH:mm'. */
  at?: string
  /** IANA time zone, e.g. 'Asia/Shanghai'. */
  timezone: string
  /** Interval mode only: hours between runs. */
  intervalHours?: number
}

/** Which model the *host* should run the distillation session with. The hub
 * never calls a model — it only records the operator's choice so the DSH
 * schedule adapter can bind it with `agent.model.select()` before turn 1 and
 * so the run record says which model produced a batch. */
export interface DistillModel {
  provider: string
  model: string
  /** Provider-owned reasoning effort id (omitted = Auto). */
  reasoningEffort?: string
}

/** What to distill and where the proposals may land. `destination` is the
 * sanctioned ascent path: project (default) keeps extraction local; domain is
 * the explicit promotion path (still a proposal, still human-approved). */
export interface DistillScope {
  /** Knowledge types to extract; empty = all supported types. */
  types: string[]
  includeTags: string[]
  excludeTags: string[]
  destination: 'project' | 'domain'
  domainId?: string
}

/** Quality gates. They are deliberately explicit config data (never hidden
 * magic numbers) so the panel can explain and the operator can tune them. */
export interface DistillThresholds {
  /** Proposal/entry similarity at or above this = duplicate → supersedes. */
  duplicateSimilarity: number
  /** Similarity at or above this (same type) = merge candidate. */
  mergeSimilarity: number
  /** Approved entries not verified for this many days become aging rows. */
  agingDays: number
  /** Minimum evidence refs a proposal must carry (skill enforced). */
  minEvidenceRefs: number
  /** Skip a scheduled run when fewer new ledger events are pending. */
  minEvents: number
  /** Review-queue backpressure: stop generating at this depth. */
  queuePressure: number
}

export interface DistillConfig {
  enabled: boolean
  schedule: DistillSchedule
  window: { maxHours: number; maxEvents: number }
  batch: { maxCandidates: number; shardEvents: number }
  missed: { policy: MissedPolicy; maxCatchupDays: number; concurrency: ConcurrencyPolicy }
  trust: { autoPromote: boolean; autoPromoteTypes: string[]; dailyAutoCap: number; autoTtlDays: number }
  notify: { onFailure: boolean; zeroOutputAlertAfter: number }
  model: DistillModel | null
  scope: DistillScope
  thresholds: DistillThresholds
}

export type DistillRunStatus = 'planned' | 'extracting' | 'staged' | 'reviewing' | 'closed' | 'abandoned' | 'failed'

export interface DistillRunCounts {
  candidates: number
  proposed: number
  approved: number
  rejected: number
  deferred: number
  autoPromoted: number
}

export interface DistillRun {
  id: string
  status: DistillRunStatus
  /** 'schedule' | 'manual' | 'catchup' */
  trigger: string
  startedAt: string
  finishedAt?: string
  durationMs?: number
  /** Event-id window this run covers (research §9.3: event ids, not just timestamps). */
  window: { from: string; to: string; maxHours: number; maxEvents: number }
  model?: string
  promptVersion: string
  counts: DistillRunCounts
  watermarkBefore: string
  watermarkAfter?: string
  /** Set when this run repairs a rejected/rolled-back batch. */
  repairOf?: string
  repairId?: string
  repairFeedback?: string
  error?: string
  notes?: string
}

export const DISTILL_PROMPT_VERSION = 'distill-v2'
/** Runs older than this keep their terminal status; a 'running' one is stale. */
export const RUN_STALE_MS = 6 * 3600_000
/** Research §10.2: quality degrades once the review queue passes ~50 items. */
export const QUEUE_PRESSURE = 50

const KNOWN_TYPES = new Set([
  'decision',
  'constraint',
  'knowledge',
  'process',
  'api-catalog',
  'runtime-base',
  'open-questions',
  'playbooks',
  'assets',
])

export function distillDir(root: string): string {
  return join(root, 'records', DISTILL_DIR)
}

export function distillConfigPath(root: string): string {
  return join(distillDir(root), DISTILL_CONFIG_FILE)
}

export function distillRunsDir(root: string): string {
  return join(distillDir(root), 'runs')
}

export function defaultDistillConfig(): DistillConfig {
  return {
    enabled: false,
    schedule: { mode: 'weekly', days: ['MO'], at: '09:00', timezone: 'Asia/Shanghai' },
    window: { maxHours: 72, maxEvents: 500 },
    batch: { maxCandidates: 30, shardEvents: 200 },
    missed: { policy: 'merge', maxCatchupDays: 7, concurrency: 'forbid' },
    // autoPromote stays OFF by default: "审核以后方可入库" is the product rule.
    trust: { autoPromote: false, autoPromoteTypes: ['knowledge', 'assets'], dailyAutoCap: 5, autoTtlDays: 90 },
    notify: { onFailure: true, zeroOutputAlertAfter: 2 },
    model: null,
    scope: { types: [], includeTags: [], excludeTags: [], destination: 'project' },
    thresholds: {
      duplicateSimilarity: 0.72,
      mergeSimilarity: 0.32,
      agingDays: 90,
      minEvidenceRefs: 1,
      minEvents: 1,
      queuePressure: QUEUE_PRESSURE,
    },
  }
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function strings(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback
  return value.map((v) => String(v).trim()).filter((v) => v !== '')
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Merge a partial config over the defaults, validating every field. */
export function normalizeDistillConfig(input: unknown): DistillConfig {
  const base = defaultDistillConfig()
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const sched = (typeof raw['schedule'] === 'object' && raw['schedule'] !== null ? raw['schedule'] : {}) as Record<string, unknown>
  const win = (typeof raw['window'] === 'object' && raw['window'] !== null ? raw['window'] : {}) as Record<string, unknown>
  const batch = (typeof raw['batch'] === 'object' && raw['batch'] !== null ? raw['batch'] : {}) as Record<string, unknown>
  const missed = (typeof raw['missed'] === 'object' && raw['missed'] !== null ? raw['missed'] : {}) as Record<string, unknown>
  const trust = (typeof raw['trust'] === 'object' && raw['trust'] !== null ? raw['trust'] : {}) as Record<string, unknown>
  const notify = (typeof raw['notify'] === 'object' && raw['notify'] !== null ? raw['notify'] : {}) as Record<string, unknown>
  const model = (typeof raw['model'] === 'object' && raw['model'] !== null ? raw['model'] : null) as Record<string, unknown> | null
  const scope = (typeof raw['scope'] === 'object' && raw['scope'] !== null ? raw['scope'] : {}) as Record<string, unknown>
  const thresholds = (typeof raw['thresholds'] === 'object' && raw['thresholds'] !== null ? raw['thresholds'] : {}) as Record<string, unknown>

  const modeRaw = sched['mode']
  const mode: DistillMode = modeRaw === 'daily' || modeRaw === 'weekly' || modeRaw === 'interval' ? modeRaw : base.schedule.mode
  const atRaw = typeof sched['at'] === 'string' ? sched['at'] : base.schedule.at
  const at = typeof atRaw === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(atRaw) ? atRaw : base.schedule.at
  const daysRaw = Array.isArray(sched['days']) ? (sched['days'] as unknown[]).map(String) : base.schedule.days
  const validDay = /^(MO|TU|WE|TH|FR|SA|SU)$/
  const days = (daysRaw ?? []).filter((d) => validDay.test(d))
  const timezone = typeof sched['timezone'] === 'string' && sched['timezone'].trim() !== '' ? sched['timezone'].trim() : base.schedule.timezone

  const provider = typeof model?.['provider'] === 'string' ? model['provider'].trim() : ''
  const modelId = typeof model?.['model'] === 'string' ? model['model'].trim() : ''
  const resolvedModel: DistillModel | null =
    provider !== '' && modelId !== ''
      ? {
          provider,
          model: modelId,
          ...(typeof model?.['reasoningEffort'] === 'string' && (model['reasoningEffort'] as string).trim() !== ''
            ? { reasoningEffort: (model['reasoningEffort'] as string).trim() }
            : {}),
        }
      : null

  const destination = scope['destination'] === 'domain' ? 'domain' : 'project'
  const domainId = typeof scope['domainId'] === 'string' ? scope['domainId'].trim() : ''
  const duplicateSimilarity = clamp(thresholds['duplicateSimilarity'], base.thresholds.duplicateSimilarity, 0.5, 0.99)
  const mergeSimilarity = Math.min(
    clamp(thresholds['mergeSimilarity'], base.thresholds.mergeSimilarity, 0.05, 0.9),
    Math.max(0.05, duplicateSimilarity - 0.01),
  )

  return {
    enabled: bool(raw['enabled'], base.enabled),
    schedule: {
      mode,
      days: days.length > 0 ? days : base.schedule.days,
      at,
      timezone,
      intervalHours: mode === 'interval' ? num(sched['intervalHours'], 24, 1, 24 * 30) : undefined,
    },
    window: {
      maxHours: num(win['maxHours'], base.window.maxHours, 1, 24 * 90),
      maxEvents: num(win['maxEvents'], base.window.maxEvents, 1, 100_000),
    },
    batch: {
      // Cap the per-run candidate count at the review-fatigue threshold.
      maxCandidates: num(batch['maxCandidates'], base.batch.maxCandidates, 1, QUEUE_PRESSURE),
      shardEvents: num(batch['shardEvents'], base.batch.shardEvents, 10, 100_000),
    },
    missed: {
      policy: missed['policy'] === 'skip' ? 'skip' : 'merge',
      maxCatchupDays: num(missed['maxCatchupDays'], base.missed.maxCatchupDays, 0, 90),
      concurrency: missed['concurrency'] === 'replace' ? 'replace' : 'forbid',
    },
    trust: {
      autoPromote: bool(trust['autoPromote'], base.trust.autoPromote),
      autoPromoteTypes: Array.isArray(trust['autoPromoteTypes'])
        ? (trust['autoPromoteTypes'] as unknown[]).map(String)
        : base.trust.autoPromoteTypes,
      dailyAutoCap: num(trust['dailyAutoCap'], base.trust.dailyAutoCap, 0, 100),
      autoTtlDays: num(trust['autoTtlDays'], base.trust.autoTtlDays, 0, 3650),
    },
    notify: {
      onFailure: bool(notify['onFailure'], base.notify.onFailure),
      zeroOutputAlertAfter: num(notify['zeroOutputAlertAfter'], base.notify.zeroOutputAlertAfter, 0, 100),
    },
    model: resolvedModel,
    scope: {
      types: strings(scope['types'], base.scope.types).filter((type) => KNOWN_TYPES.has(type)),
      includeTags: strings(scope['includeTags'], base.scope.includeTags),
      excludeTags: strings(scope['excludeTags'], base.scope.excludeTags),
      destination,
      ...(destination === 'domain' && domainId !== '' ? { domainId } : {}),
    },
    thresholds: {
      duplicateSimilarity,
      mergeSimilarity,
      agingDays: num(thresholds['agingDays'], base.thresholds.agingDays, 1, 3650),
      minEvidenceRefs: num(thresholds['minEvidenceRefs'], base.thresholds.minEvidenceRefs, 0, 10),
      minEvents: num(thresholds['minEvents'], base.thresholds.minEvents, 0, 10_000),
      queuePressure: num(thresholds['queuePressure'], base.thresholds.queuePressure, 5, 500),
    },
  }
}

export function readDistillConfig(root: string): DistillConfig {
  const path = distillConfigPath(root)
  if (!existsSync(path)) return defaultDistillConfig()
  try {
    return normalizeDistillConfig(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return defaultDistillConfig()
  }
}

/**
 * In-process notification for host adapters: the DSH adapter turns this into
 * a schedule reconcile, so saving the panel updates the automation task
 * without a plugin reload. Standalone `memhub serve` simply has no listener.
 */
export type DistillConfigListener = (root: string, config: DistillConfig) => void
const configListeners = new Set<DistillConfigListener>()

export function onDistillConfigChanged(listener: DistillConfigListener): () => void {
  configListeners.add(listener)
  return () => configListeners.delete(listener)
}

export function writeDistillConfig(root: string, input: unknown): DistillConfig {
  const config = normalizeDistillConfig(input)
  const dir = distillDir(root)
  mkdirSync(dir, { recursive: true })
  atomicWrite(distillConfigPath(root), JSON.stringify(config, null, 2) + '\n')
  for (const listener of configListeners) {
    try {
      listener(root, config)
    } catch {
      // A broken listener must never block the config write.
    }
  }
  return config
}

// ── time-zone aware scheduling ────────────────────────────────────────────

/** Offset of `tz` wall clock from UTC at instant `date`, in ms. */
function tzOffsetMs(date: Date, tz: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const parts: Record<string, string> = {}
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value
  }
  const hour = Number(parts['hour'] ?? '0') % 24
  const asUtc = Date.UTC(
    Number(parts['year'] ?? '1970'),
    Number(parts['month'] ?? '1') - 1,
    Number(parts['day'] ?? '1'),
    hour,
    Number(parts['minute'] ?? '0'),
    Number(parts['second'] ?? '0'),
  )
  return asUtc - date.getTime()
}

/** Build a UTC instant from a wall-clock time in `tz` (DST-safe by iteration). */
function wallToUtc(tz: string, y: number, m: number, d: number, hh: number, mm: number): number {
  const wallAsUtc = Date.UTC(y, m - 1, d, hh, mm, 0)
  let ts = wallAsUtc
  for (let i = 0; i < 3; i += 1) {
    ts = wallAsUtc - tzOffsetMs(new Date(ts), tz)
  }
  return ts
}

const WEEKDAY_INDEX: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }

/** Local calendar parts of an instant in `tz`. */
function zonedDateParts(date: Date, tz: string): { y: number; m: number; d: number; weekday: number } {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' })
  const parts: Record<string, string> = {}
  for (const p of dtf.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value
  }
  const wd = (parts['weekday'] ?? 'Sun').slice(0, 2).toUpperCase()
  return {
    y: Number(parts['year'] ?? '1970'),
    m: Number(parts['month'] ?? '1'),
    d: Number(parts['day'] ?? '1'),
    weekday: WEEKDAY_INDEX[wd] ?? 0,
  }
}

/** Most recent trigger instant at or before `from`, or null when none landed yet. */
export function previousTriggerAt(config: DistillConfig, from: Date): string | null {
  const { schedule } = config
  const tz = schedule.timezone
  if (schedule.mode === 'interval') {
    // Interval without a previous run has no anchor — treat "now" as due.
    return null
  }
  const at = schedule.at ?? '09:00'
  const [hh, mm] = at.split(':').map(Number) as [number, number]
  const wanted = schedule.mode === 'weekly' ? new Set((schedule.days ?? ['MO']).map((d) => WEEKDAY_INDEX[d] ?? 1)) : null
  const start = zonedDateParts(from, tz)
  for (let offset = 0; offset >= -400; offset -= 1) {
    const probe = new Date(Date.UTC(start.y, start.m - 1, start.d + offset, 12, 0, 0))
    const parts = zonedDateParts(probe, tz)
    if (wanted !== null && !wanted.has(parts.weekday)) continue
    const candidate = wallToUtc(tz, parts.y, parts.m, parts.d, hh, mm)
    if (candidate <= from.getTime()) return new Date(candidate).toISOString()
  }
  return null
}

/**
 * Next trigger instant (ISO) strictly after `from`.
 * Returns null when the schedule can never fire (interval mode without a base).
 */
export function nextTriggerAt(config: DistillConfig, from: Date, lastRunAt?: string): string | null {
  const { schedule } = config
  const tz = schedule.timezone
  if (schedule.mode === 'interval') {
    const hours = schedule.intervalHours ?? 24
    const anchor = lastRunAt !== undefined && lastRunAt !== '' ? Date.parse(lastRunAt) : NaN
    const base = Number.isNaN(anchor) ? from.getTime() : anchor
    return new Date(base + hours * 3600_000).toISOString()
  }
  const at = schedule.at ?? '09:00'
  const [hh, mm] = at.split(':').map(Number) as [number, number]
  const wanted = schedule.mode === 'weekly' ? new Set((schedule.days ?? ['MO']).map((d) => WEEKDAY_INDEX[d] ?? 1)) : null
  const start = zonedDateParts(from, tz)
  for (let offset = 0; offset <= 400; offset += 1) {
    const probe = new Date(Date.UTC(start.y, start.m - 1, start.d + offset, 12, 0, 0))
    const parts = zonedDateParts(probe, tz)
    if (wanted !== null && !wanted.has(parts.weekday)) continue
    const candidate = wallToUtc(tz, parts.y, parts.m, parts.d, hh, mm)
    if (candidate > from.getTime()) return new Date(candidate).toISOString()
  }
  return null
}

// ── run records ───────────────────────────────────────────────────────────

export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 6)
  return `RUN-${stamp}-${rand}`
}

export function emptyRunCounts(): DistillRunCounts {
  return { candidates: 0, proposed: 0, approved: 0, rejected: 0, deferred: 0, autoPromoted: 0 }
}

function runPath(root: string, id: string): string {
  return join(distillRunsDir(root), `${id}.json`)
}

export function writeRun(root: string, run: DistillRun): DistillRun {
  const dir = distillRunsDir(root)
  mkdirSync(dir, { recursive: true })
  atomicWrite(runPath(root, run.id), JSON.stringify(run, null, 2) + '\n')
  return run
}

export function readRun(root: string, id: string): DistillRun | null {
  const path = runPath(root, id)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as DistillRun
  } catch {
    return null
  }
}

/** Runs newest-first. */
export function listRuns(root: string, limit = 20): DistillRun[] {
  const dir = distillRunsDir(root)
  if (!existsSync(dir)) return []
  const runs: DistillRun[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    try {
      runs.push(JSON.parse(readFileSync(join(dir, file), 'utf8')) as DistillRun)
    } catch {
      // skip unreadable run record
    }
  }
  runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
  return runs.slice(0, limit)
}

/** A run that claims to be in flight but clearly died. */
export function isRunStale(run: DistillRun, now = Date.now()): boolean {
  const active = run.status === 'planned' || run.status === 'extracting'
  if (!active) return false
  const started = Date.parse(run.startedAt)
  return !Number.isNaN(started) && now - started > RUN_STALE_MS
}

/** A run that finished extracting: staged/reviewing means "proposals are in
 * the second review queue", which is a terminal *execution* state even while
 * the review itself is still pending. Treating it as in-flight was the bug
 * that made a weekly schedule fire on every poll forever. */
export function isRunFinished(run: DistillRun): boolean {
  return run.finishedAt !== undefined || run.status === 'closed' || run.status === 'failed' || run.status === 'abandoned'
}

export interface DistillStatus {
  config: DistillConfig
  /** ISO of the next scheduled trigger, or null when disabled/unschedulable. */
  nextAt: string | null
  due: boolean
  /** Why it is not due (empty when due). */
  reasons: string[]
  lastRun: DistillRun | null
  /** Runs whose status says "extracting" right now. */
  inflight: DistillRun | null
  /** Consecutive finished runs that produced zero proposals (silent-failure signal). */
  zeroOutputStreak: number
  /** Pending distill proposals waiting for the second review queue. */
  queueDepth: number
  /** Pending repair requests ("this batch was not expected"). */
  repairPending: number
  /** Ledger events waiting in the window; null when the caller did not supply it. */
  newEventCount: number | null
}

/**
 * Decide whether a scheduled run should fire now. Pure read.
 *
 * Order matters: disabled → in-flight (concurrency forbid) → queue pressure →
 * too little material → schedule. Every refusal carries a human-readable
 * reason so the panel can explain itself instead of silently doing nothing.
 */
export function computeDistillStatus(
  root: string,
  options: { now?: Date; queueDepth?: number; newEventCount?: number; repairPending?: number } = {},
): DistillStatus {
  const now = options.now ?? new Date()
  const config = readDistillConfig(root)
  const runs = listRuns(root, 50)
  // Panel dry-runs are plumbing checks, not extraction batches: they must not
  // advance the schedule, reset the zero-output streak, or count as in-flight.
  const scheduledRuns = runs.filter((r) => r.trigger !== 'trial')
  // Newest finished run by execution time. A staged run already extracted;
  // review is a separate surface and must not keep the schedule blocked.
  const lastCompleted = scheduledRuns.find((r) => isRunFinished(r)) ?? null
  const inflightRun = scheduledRuns.find((r) => isRunStale(r, now.getTime()) === false && ['planned', 'extracting'].includes(r.status)) ?? null
  const queueDepth = options.queueDepth ?? 0
  const newEventCount = options.newEventCount ?? null
  const repairPending = options.repairPending ?? 0

  let zeroOutputStreak = 0
  for (const r of scheduledRuns) {
    if (!isRunFinished(r)) continue
    if (r.status === 'failed' || r.status === 'abandoned') continue
    if ((r.counts.proposed ?? 0) === 0) zeroOutputStreak += 1
    else break
  }

  const nextAt = config.enabled ? nextTriggerAt(config, now, lastCompleted?.startedAt) : null
  const lastDueAt = config.enabled ? previousTriggerAt(config, now) : null
  const reasons: string[] = []
  let due = false

  if (config.missed.concurrency === 'forbid' && inflightRun !== null) {
    reasons.push(`已有运行在进行中（${inflightRun.id}）`)
  } else if (repairPending > 0) {
    // A rejected/rolled-back batch is an explicit request to re-distill; it
    // overrides the schedule gate (but not an in-flight run or the human gate).
    due = true
    reasons.push(`待修复批次 ${repairPending} 条（修复请求优先）`)
  } else if (!config.enabled) {
    reasons.push('调度未启用')
  } else if (queueDepth >= config.thresholds.queuePressure) {
    // Backpressure: reduce generation instead of nagging the reviewer.
    reasons.push(`蒸馏审核队列积压 ${queueDepth} 条（阈值 ${config.thresholds.queuePressure}），先清理再生成`)
  } else if (newEventCount !== null && newEventCount < config.thresholds.minEvents) {
    reasons.push(`新增事件 ${newEventCount} 条，低于阈值 ${config.thresholds.minEvents}（安静窗口不空跑）`)
  } else if (config.schedule.mode === 'interval') {
    // Interval mode has no wall-clock occurrence to compare against; the
    // anchor is the last completed run. `previousTriggerAt` intentionally
    // returns null here, so this branch must decide due itself.
    const intervalMs = Math.max(1, config.schedule.intervalHours ?? 24) * 3_600_000
    const last = lastCompleted === null ? Number.NaN : Date.parse(lastCompleted.startedAt)
    due = Number.isNaN(last) || now.getTime() - last >= intervalMs
    if (!due) reasons.push(`间隔未到（下次 ${nextAt ?? '—'}）`)
  } else if (lastDueAt === null) {
    // Interval mode with no anchor, or a schedule that never lands.
    due = true
  } else if (lastCompleted === null) {
    // Nothing has ever run and the schedule already came up: catch up once.
    due = true
  } else {
    // Due when the last completed run started before the most recent
    // scheduled instant (i.e. that occurrence has not been served yet).
    const gapDays = (Date.parse(lastDueAt) - Date.parse(lastCompleted.startedAt)) / 86_400_000
    if (gapDays > config.missed.maxCatchupDays) {
      // Too far behind to be worth a catch-up: report it instead of silently
      // extracting a huge backlog (research: bounded catch-up).
      reasons.push(`错过补偿超期 ${Math.floor(gapDays)} 天（上限 ${config.missed.maxCatchupDays} 天），请手动触发`)
    } else {
      due = lastCompleted.startedAt < lastDueAt
      if (!due) reasons.push(`本轮已完成（下次 ${nextAt ?? '—'}）`)
    }
  }

  return { config, nextAt, due, reasons, lastRun: lastCompleted, inflight: inflightRun, zeroOutputStreak, queueDepth, repairPending, newEventCount }
}

// ── portable prompt: run the same batch from ANY agent platform ───────────

/**
 * A self-contained task prompt for schedulers that are NOT DSH (multica,
 * cron+agent, CI, a workflow platform). It names both execution channels —
 * MCP tools and the `memhub` CLI — so the platform only has to supply a model
 * and a trigger. DSH-specific pieces (schedule service, model binding, skill
 * registry) are explicitly out of scope; the platform owns them.
 */
export function portableDistillPrompt(
  root: string,
  config: DistillConfig,
  options: { cliPath?: string; workspace?: string } = {},
): string {
  const model = config.model !== null
    ? `${config.model.provider}/${config.model.model}${config.model.reasoningEffort !== undefined ? ` @${config.model.reasoningEffort}` : ''}（DSH 会绑定；其他平台忽略，由平台提供模型，只把它记进 run meta）`
    : '由你的平台提供（hub 不持有模型）'
  const scope = [
    `destination=${config.scope.destination}${config.scope.domainId !== undefined ? ` (${config.scope.domainId})` : ''}`,
    config.scope.types.length > 0 ? `types=${config.scope.types.join(',')}` : 'types=all',
    config.scope.includeTags.length > 0 ? `includeTags=${config.scope.includeTags.join(',')}` : '',
    config.scope.excludeTags.length > 0 ? `excludeTags=${config.scope.excludeTags.join(',')}` : '',
  ].filter((s) => s !== '').join('；')
  const cli = options.cliPath !== undefined && options.cliPath !== ''
    ? `node ${JSON.stringify(options.cliPath)}`
    : 'memhub'
  const workspace = options.workspace !== undefined && options.workspace !== '' ? options.workspace : undefined
  const wsFlag = workspace !== undefined ? ` --workspace ${JSON.stringify(workspace)}` : ''
  const rootArg = `--root ${JSON.stringify(root)}${wsFlag}`

  return [
    '[memhub 定时蒸馏任务 · 任意平台版]',
    `Hub 根目录：${root}`,
    `工作区身份：${workspace ?? '由 MCP/CLI 的启动目录决定（cwd 是项目根时正确；否则请传 --workspace）'}`,
    `调度：${config.schedule.mode} ${config.schedule.at ?? ''} ${config.schedule.timezone}`,
    `模型：${model}`,
    `范围：${scope}`,
    `窗口：最近 ${config.window.maxHours} 小时 / 最多 ${config.window.maxEvents} 个事件；单轮最多 ${config.batch.maxCandidates} 条候选；每条至少 ${config.thresholds.minEvidenceRefs} 条证据`,
    `阈值：duplicate=${config.thresholds.duplicateSimilarity}、merge=${config.thresholds.mergeSimilarity}、aging=${config.thresholds.agingDays} 天、minEvents=${config.thresholds.minEvents}、queuePressure=${config.thresholds.queuePressure}`,
    '',
    '执行通道（任选其一；有 MCP 时优先 A）：',
    `A. MCP：把 \`memhub mcp --root ${JSON.stringify(root)}${wsFlag}\` 注册为 stdio MCP server；工具：memory_distill / memory_propose / memory_search / memory_get / memory_cite / memory_close_task。`,
    `B. Shell：\`${cli}\`（CLI 已内置同样的语义；所有命令加 ${rootArg}）。`,
    '',
    '步骤：',
    '1. 判断该不该跑：memory_distill({action:"due"}) 或 `' + cli + ' distill due ' + rootArg + '`。due=false 时用一句话说明原因并结束，不要空跑。',
    '2. 开批次：memory_distill({action:"start", trigger:"schedule"}) 或 `' + cli + ' distill run start --run-id <RUN-id> --trigger schedule ' + rootArg + '`。',
    '3. 取材料：memory_distill({action:"material"}) 或 `' + cli + ' extract material ' + rootArg + '`。',
    '4. 整理预检：memory_distill({action:"curate"}) 或 `' + cli + ' curate ' + rootArg + '`。',
    '4b. 若 material.repair 非空：这是修复运行，按反馈修正，不要重复被拒标题；修正既有条目用 supersedes。',
    '5. 按下面的规则提取，逐条提交候选：memory_propose({...}) 或 `' + cli + ' propose ' + rootArg + ' --input proposals.json`。每条必须带 origin="distill"、originId=<RUN-id>、sourceRefs（含 ≤200 字原文证据）；重复/再萃取用 supersedes。',
    '6. 收尾：memory_distill({action:"finish", runId, counts:{...}}) 或 `' + cli + ' distill run finish --run-id <RUN-id> --counts \'{...}\' ' + rootArg + '`；失败用 fail，**不要** finish。',
    '7. 向用户汇报：runId、扫描事件数、提案数、自检丢弃数、当前审核队列深度。',
    '',
    '提取规则（与 skills/memory-distill/SKILL.md 一致的核心）：',
    '- 一条一结论，句句自含：前提 → 对象 → 结论 → 代价；不要只写名词短语。',
    '- 负向清单优先：不抽可从代码/文档直接推导的、一次性的临时状态、敏感信息、无证据的推测、已存在的条目。',
    '- 证据必须可追溯：引用原文片段（≤200 字），不是模型自述。',
    '- 去环境细节：具体参数→占位符，per-env 细节单独章节。',
    '- 宁少勿滥：候选数不超过单轮上限；审核疲劳在 20 条后开始。',
    '- 类型决定审核等级：decision/constraint/api-catalog 逐条，其余可批量。',
    '- 分层：单条原子事实默认 L1；由多条 L1 归纳出的场景/流程用 layer="L2"；跨场景的原则/模板用 layer="L3"（memory_propose 的 layer 参数，批准后保留；不填就按 L1 归档）。',
    '- 合并优先：material.entryMergeGroups（或 curate.entryMerges）给出相似已入库组时，每组先写一条**精炼合并稿**，distilledFrom 列出该组全部 id；批准后这些来源自动废弃进回收站。语义不同/结论冲突的条目不要硬合。',
    '- 质量门：证据不足、与 entries/pendingTitles/recentRejected 重复、代码可直接推导、空泛的正确废话、凑数一律丢弃；没有合格候选就提交 0 条并如实汇报。',
    '- 坏提案示例：任务回写流水账、「注意配置正确性」这类空话、「某组件有几个坑」清单拼接、与 recentRejected 同义的换皮版。',
    '',
    '硬约束：',
    '- **绝不**调用 memory_commit / `memhub inbox approve` / 直接写 knowledge/；批准只能由人在面板「蒸馏审核」（127.0.0.1:7777）或 `memhub inbox approve` 完成。',
    '- **不要**运行 `extract done`（finish 已负责推进水位；擅自推进会丢事件）。',
    '- 零产出就如实说「本轮无新增知识」，不要编造条目；连续零产出是需要排查的信号。',
    '- 平台没有 MCP 时，用 CLI 的 propose 写 pending：候选仍是 pending，不是入库。',
  ].join('\n')
}

// ── repair requests: "this batch is not what we expected" ────────────────

export type RepairStatus = 'pending' | 'consumed' | 'cancelled'

export interface RepairRequest {
  id: string
  status: RepairStatus
  createdAt: string
  targetRunId: string
  feedback: string
  rejectedProposalIds: string[]
  /** Snapshot of the rejected candidates (the files are gone afterwards). */
  rejectedProposals: Array<{ id: string; type: string; title: string; summary: string }>
  rolledBackIds: string[]
  attempts: number
  consumedByRunId?: string
}

export interface RepairRequestInput {
  targetRunId?: string
  proposalIds?: string[]
  feedback: string
  /** Reject every remaining proposal of the target run (default true). */
  rejectPending?: boolean
  /** Roll back approved entries produced by the run (default true). */
  rollbackApproved?: boolean
}

export type RepairRequestedListener = (root: string, repair: RepairRequest) => void

const repairListeners = new Set<RepairRequestedListener>()

/** Host adapters use this to create an immediate one-time repair task. */
export function onRepairRequested(listener: RepairRequestedListener): () => void {
  repairListeners.add(listener)
  return () => repairListeners.delete(listener)
}

export function repairDir(root: string): string {
  return join(distillDir(root), 'repairs')
}

function repairPath(root: string, id: string): string {
  return join(repairDir(root), `${id}.json`)
}

export function newRepairId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `REP-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export function readRepair(root: string, id: string): RepairRequest | null {
  const path = repairPath(root, id)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as RepairRequest
  } catch {
    return null
  }
}

export function writeRepair(root: string, repair: RepairRequest): RepairRequest {
  mkdirSync(repairDir(root), { recursive: true })
  atomicWrite(repairPath(root, repair.id), JSON.stringify(repair, null, 2) + '\n')
  return repair
}

export function listRepairs(root: string, status?: RepairStatus): RepairRequest[] {
  const dir = repairDir(root)
  if (!existsSync(dir)) return []
  const repairs: RepairRequest[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    try {
      const repair = JSON.parse(readFileSync(join(dir, file), 'utf8')) as RepairRequest
      if (status === undefined || repair.status === status) repairs.push(repair)
    } catch {
      // skip unreadable request
    }
  }
  repairs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  return repairs
}

/**
 * Mark a reviewed batch as "not what we expected":
 *  1. reject its remaining pending proposals (with the feedback in the ledger),
 *  2. roll back/deprecate entries already approved from that run,
 *  3. write a pending repair request that the next run consumes as context.
 * Does NOT auto-approve anything; the repair run still produces proposals.
 */
export function requestRepair(
  root: string,
  input: RepairRequestInput,
  helpers: { appendLedger: (root: string, record: LedgerRecord) => void },
): RepairRequest {
  const feedback = input.feedback.trim()
  if (feedback === '') throw new HubError(ErrorCode.E_VALIDATION, 'repair feedback is required')
  const proposals = listProposals(root)
  let targetRunId = input.targetRunId?.trim() ?? ''
  if (targetRunId === '') {
    const ids = input.proposalIds ?? []
    const found = proposals.find((p) => ids.includes(p.id))
    if (found !== undefined && typeof found.frontmatter.extra['origin_id'] === 'string') {
      targetRunId = found.frontmatter.extra['origin_id'] as string
    }
  }
  if (targetRunId === '') {
    throw new HubError(ErrorCode.E_VALIDATION, 'targetRunId (or proposalIds belonging to one run) is required')
  }
  const rejectedProposalIds: string[] = []
  const rejectedProposals: RepairRequest['rejectedProposals'] = []
  if (input.rejectPending !== false) {
    const targets = proposals.filter(
      (p) => p.frontmatter.extra['origin_id'] === targetRunId || (input.proposalIds ?? []).includes(p.id),
    )
    for (const proposal of targets) {
      const snapshot = {
        id: proposal.id,
        type: proposal.frontmatter.type,
        title: proposal.frontmatter.title,
        summary: proposal.frontmatter.summary,
      }
      try {
        rejectProposal(root, proposal.id, `repair: ${feedback}`, helpers)
        rejectedProposalIds.push(proposal.id)
        rejectedProposals.push(snapshot)
      } catch {
        // already gone / already rejected
      }
    }
  }
  const rolledBackIds: string[] = []
  if (input.rollbackApproved !== false) {
    const runEntries = listEntries(root, { includeSoftRemoved: false }).filter(
      (entry) => entry.frontmatter.extra['origin_id'] === targetRunId,
    )
    for (const entry of runEntries) {
      const id = entry.frontmatter.id
      try {
        if (typeof entry.frontmatter.extra['derived_from'] === 'string') rollbackDistill(root, id)
        if (getEntry(root, id).frontmatter.status === 'accepted') {
          deprecateEntry(root, id, `repair: ${feedback}`, { appendLedger: helpers.appendLedger })
        }
        rolledBackIds.push(id)
      } catch {
        // leave the entry for manual repair; the request still records intent
      }
    }
  }
  const repair: RepairRequest = {
    id: newRepairId(),
    status: 'pending',
    createdAt: new Date().toISOString(),
    targetRunId,
    feedback,
    rejectedProposalIds,
    rejectedProposals,
    rolledBackIds,
    attempts: 0,
  }
  writeRepair(root, repair)
  for (const listener of repairListeners) {
    try {
      listener(root, repair)
    } catch {
      // a broken listener must not fail the request
    }
  }
  return repair
}

export function consumeRepair(root: string, id: string, runId: string): RepairRequest | null {
  const repair = readRepair(root, id)
  if (repair === null) return null
  const next: RepairRequest = { ...repair, status: 'consumed', consumedByRunId: runId, attempts: repair.attempts + 1 }
  return writeRepair(root, next)
}

export function cancelRepair(root: string, id: string): RepairRequest | null {
  const repair = readRepair(root, id)
  if (repair === null) return null
  return writeRepair(root, { ...repair, status: 'cancelled' })
}

// ── run lifecycle helpers (shared by CLI, panel API and MCP tool) ─────────

export interface StartRunOptions {
  runId?: string
  trigger?: string
  model?: string
  promptVersion?: string
  to?: string
  /** Repair request this run is addressing (defaults to the oldest pending). */
  repairId?: string
}

/** Open a run. Idempotent on the run id: a retried start resumes the record. */
export function startRunRecord(root: string, options: StartRunOptions = {}): { run: DistillRun; resumed: boolean } {
  const runId = options.runId !== undefined && options.runId.trim() !== '' ? options.runId.trim() : newRunId()
  const existing = readRun(root, runId)
  if (existing !== null) return { run: existing, resumed: true }
  const watermark = readExtractState(root).lastExtractedAt
  const config = readDistillConfig(root)
  const repairCandidate = options.repairId !== undefined
    ? readRepair(root, options.repairId)
    : (listRepairs(root, 'pending')[0] ?? null)
  const repair = repairCandidate?.status === 'pending' ? repairCandidate : null
  const run: DistillRun = {
    id: runId,
    status: 'extracting',
    trigger: options.trigger ?? 'manual',
    startedAt: new Date().toISOString(),
    window: {
      from: watermark,
      to: options.to ?? new Date().toISOString(),
      maxHours: config.window.maxHours,
      maxEvents: config.window.maxEvents,
    },
    ...(options.model !== undefined && options.model !== ''
      ? { model: options.model }
      : config.model !== null
        ? { model: `${config.model.provider}/${config.model.model}` }
        : {}),
    ...(repair !== null ? { repairOf: repair.targetRunId, repairId: repair.id, repairFeedback: repair.feedback } : {}),
    promptVersion: options.promptVersion ?? DISTILL_PROMPT_VERSION,
    counts: emptyRunCounts(),
    watermarkBefore: watermark,
  }
  return { run: writeRun(root, run), resumed: false }
}

/**
 * Close an extraction run: proposals are staged for the second review queue
 * AND the extraction watermark advances to the material snapshot time. This
 * is the transaction boundary the old flow missed — without it every run
 * re-read the whole ledger and ping-ponged the same events into duplicates.
 */
export function finishRunRecord(root: string, runId: string, counts: Partial<DistillRunCounts> = {}): DistillRun {
  const existing = readRun(root, runId)
  if (existing === null) throw new Error(`distill run not found: ${runId}`)
  const finishedAt = new Date().toISOString()
  const merged: DistillRunCounts = { ...emptyRunCounts(), ...existing.counts, ...counts }
  const run: DistillRun = {
    ...existing,
    status: 'staged',
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(existing.startedAt)),
    counts: merged,
    watermarkAfter: existing.window.to,
  }
  writeRun(root, run)
  // Only advance after the run record is durable. `window.to` (material
  // snapshot), not `finishedAt`, so events during the run are not lost.
  const previous = readExtractState(root).lastExtractedAt
  if (existing.window.to === '' || existing.window.to > previous) writeExtractState(root, existing.window.to)
  if (existing.repairId !== undefined) consumeRepair(root, existing.repairId, runId)
  return run
}

export function failRunRecord(root: string, runId: string, error: string): DistillRun {
  const existing = readRun(root, runId)
  if (existing === null) throw new Error(`distill run not found: ${runId}`)
  const run: DistillRun = {
    ...existing,
    status: 'failed',
    finishedAt: existing.finishedAt ?? new Date().toISOString(),
    error: error === '' ? 'unspecified failure' : error,
  }
  writeRun(root, run)
  return run
}

/** Pending distill proposal count per `origin_id` run id. */
export function pendingDistillByRun(root: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const proposal of listProposals(root)) {
    if (proposal.frontmatter.extra['origin'] !== 'distill') continue
    if (isProposalDeferred(proposal)) continue
    const runId = proposal.frontmatter.extra['origin_id']
    if (typeof runId !== 'string' || runId === '') continue
    counts.set(runId, (counts.get(runId) ?? 0) + 1)
  }
  return counts
}

/**
 * Turn staged runs into `closed` once their batch has been completely
 * reviewed. Called by read paths that already tolerate local state writes
 * (panel GET, CLI status, tool status) so the panel never shows a finished
 * batch as "待审核" forever after the reviewer processed it.
 */
export function closeReviewedRuns(root: string): number {
  const pending = pendingDistillByRun(root)
  let closed = 0
  for (const run of listRuns(root, 200)) {
    if (run.status !== 'staged' && run.status !== 'reviewing') continue
    if ((pending.get(run.id) ?? 0) > 0) continue
    try {
      writeRun(root, { ...run, status: 'closed' })
      closed += 1
    } catch {
      // A read-only hub must still serve the read path; the status simply
      // stays `staged` until a writer can reconcile it.
    }
  }
  return closed
}

// ── provenance rollback: restore the L1 sources a distilled entry retired ──

export interface RollbackDistillOptions {
  /** Also deprecate the distilled entry itself (a full revert). */
  deprecateDerived?: boolean
  reason?: string
}

export interface RollbackDistillResult {
  derivedId: string
  derivedFrom: string[]
  restored: string[]
  skipped: Array<{ id: string; reason: string }>
  derivedDeprecated: boolean
}

function distilledIds(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\s+/).map((id) => id.trim()).filter((id) => id !== '')
  if (Array.isArray(value)) return value.map(String).map((id) => id.trim()).filter((id) => id !== '')
  return []
}

/**
 * Undo the source retirement performed by approving a distilled entry.
 *
 * Only sources linked by a `knowledge.retired_by_distill` ledger event for
 * THIS derived id are restored — a source that was already deprecated for
 * another reason is left alone. The operation is append-only: restores and
 * the rollback itself are both ledgered, so it can be audited/replayed and
 * repeated safely (already-accepted sources are skipped).
 */
export function rollbackDistill(
  root: string,
  derivedId: string,
  options: RollbackDistillOptions = {},
): RollbackDistillResult {
  const derived = getEntry(root, derivedId)
  const ids = distilledIds(derived.frontmatter.extra['derived_from'])
  if (ids.length === 0) {
    throw new HubError(ErrorCode.E_VALIDATION, `entry ${derivedId} has no derived_from sources to roll back`, { derivedId })
  }
  const ledger = readLedger(ledgerPath(root)) as Array<Record<string, unknown>>
  const retiredByThis = new Set(
    ledger
      .filter((record) => record['type'] === 'knowledge.retired_by_distill' && record['distilledInto'] === derivedId && typeof record['id'] === 'string')
      .map((record) => record['id'] as string),
  )
  const restored: string[] = []
  const skipped: Array<{ id: string; reason: string }> = []
  const append = (_root: string, record: Parameters<typeof appendLedger>[1]): void => {
    appendLedger(ledgerPath(root), record)
  }
  for (const id of ids) {
    if (!retiredByThis.has(id)) {
      skipped.push({ id, reason: 'was not retired by this distilled entry (no ledger link)' })
      continue
    }
    try {
      const entry = getEntry(root, id)
      if (entry.frontmatter.status !== 'deprecated') {
        skipped.push({ id, reason: `current status is ${entry.frontmatter.status}` })
        continue
      }
      restoreEntry(root, id, options.reason ?? `rollback distill: ${derivedId}`, { appendLedger: append })
      restored.push(id)
    } catch (error) {
      skipped.push({ id, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  let derivedDeprecated = false
  if (options.deprecateDerived === true) {
    deprecateEntry(root, derivedId, options.reason ?? `rolled back distill (sources restored)`, { appendLedger: append })
    derivedDeprecated = true
  }
  // Reverse the reference migration: L2 scenarios / L3 cores that were pointed
  // at the distilled entry now point back at the restored sources.
  const retargeted = derivedDeprecated && restored.length > 0
    ? retargetReferences(root, new Map([[derivedId, restored]]), { appendLedger: append }, { skipIds: [derivedId, ...restored] })
    : []
  append(root, {
    type: 'knowledge.distill.rolled_back',
    derivedId,
    restored,
    skipped: skipped.map((s) => s.id),
    deprecateDerived: derivedDeprecated,
    ...(retargeted.length > 0 ? { retargetedReferences: retargeted } : {}),
    at: new Date().toISOString(),
  })
  return { derivedId, derivedFrom: ids, restored, skipped, derivedDeprecated }
}
