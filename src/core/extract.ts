import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { readLedger, ledgerPath } from './ledger.js'
import { isProposalDeferred, listEntries, listProposals } from './store.js'

/**
 * Trigger-agnostic extraction protocol (ADR-0011): ANY scheduler (cron,
 * Task Scheduler, an agent-workflow platform, CI) drives extraction by
 * calling the CLI — never a specific host. The host supplies the model,
 * memhub supplies the material and the write path.
 *
 *   1. `memhub extract material`  → what changed since the last extraction
 *      (ledger events + current entries), JSON for an LLM agent to consume
 *   2. the agent distills/generalizes → `memhub propose` (pending queue)
 *   3. human approves (panel / inbox) → `memhub validate` → `memhub sync push`
 *   4. `memhub extract done`      → advances the watermark
 */

interface ExtractState {
  lastExtractedAt: string
  extractionCount: number
}

export const EXTRACT_STATE_FILE = 'extract-state.json'

function extractStatePath(root: string): string {
  return join(root, 'records', EXTRACT_STATE_FILE)
}

export function readExtractState(root: string): ExtractState {
  const path = extractStatePath(root)
  if (!existsSync(path)) return { lastExtractedAt: '', extractionCount: 0 }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ExtractState>
    return {
      lastExtractedAt: typeof raw['lastExtractedAt'] === 'string' ? raw['lastExtractedAt'] : '',
      extractionCount: typeof raw['extractionCount'] === 'number' ? raw['extractionCount'] : 0,
    }
  } catch {
    return { lastExtractedAt: '', extractionCount: 0 }
  }
}

export function writeExtractState(root: string, at: string): void {
  const previous = readExtractState(root)
  atomicWrite(
    extractStatePath(root),
    JSON.stringify({ lastExtractedAt: at, extractionCount: previous.extractionCount + 1 }, null, 2) + '\n',
  )
}

/** Minimal ledger projection for extraction: small, comparable, LLM-friendly. */
export interface ExtractLedgerEvent {
  ts: string
  actor?: string
  action?: string
  type?: string
  id?: string
  version?: number
}

export interface ExtractionMaterial {
  since: string
  now: string
  ledgerEvents: ExtractLedgerEvent[]
  truncated: boolean
  entries: Array<{ id: string; type: string; status: string; version: number; title: string; summary: string; updated: string; tags: string[] }>
  pendingTitles: string[]
  /**
   * Parked "待确认" proposals. REFERENCE ONLY: they are not accepted knowledge
   * and must not be treated as facts or re-proposed verbatim; they exist so a
   * run can avoid duplicates and borrow context.
   */
  deferred: Array<{
    id: string
    type: string
    title: string
    summary: string
    origin: string | null
    reason: string
    until: string | null
    sourceRefs: string
  }>
  /** Pending "fix this batch" feedback; empty on a normal run. */
  repair: Array<{
    id: string
    targetRunId: string
    feedback: string
    rejectedProposalIds: string[]
    rejectedProposals: Array<{ id: string; type: string; title: string; summary: string }>
    rolledBackIds: string[]
    createdAt: string
  }>
  instruction: string
}

const LEDGER_CAP = 500

/**
 * Count ledger events newer than `since` (inclusive-exclusive string order on
 * ISO timestamps). Used by the quiet-window gate: a scheduled run should be a
 * no-op when nothing happened, instead of spending a model session to
 * rediscover that fact.
 */
export function countLedgerEventsSince(root: string, since: string): number {
  const all = readLedger(ledgerPath(root)) as Array<Record<string, unknown>>
  if (since === '') return all.length
  return all.filter((r) => typeof r['ts'] === 'string' && (r['ts'] as string) > since).length
}

export interface ExtractionMaterialOptions {
  /** Bound the window by wall-clock age (catch-up must not be unbounded). */
  maxHours?: number
  /** Cap the number of ledger events returned (oldest dropped, newest kept). */
  maxEvents?: number
  /** Extra instruction lines appended by the caller (scope/thresholds/model). */
  instructionExtra?: string
  /** Pending repair feedback, resolved by the caller (avoids a store cycle). */
  repair?: ExtractionMaterial['repair']
}

export function buildExtractionMaterial(
  root: string,
  since?: string,
  options: ExtractionMaterialOptions = {},
): ExtractionMaterial {
  const state = readExtractState(root)
  const now = new Date()
  const nowIso = now.toISOString()
  const maxEvents = options.maxEvents !== undefined && options.maxEvents > 0 ? Math.min(options.maxEvents, LEDGER_CAP) : LEDGER_CAP

  let effectiveSince = since ?? state.lastExtractedAt
  // Bounded catch-up: never replay an ancient backlog just because the host
  // was offline. The floor is `now - maxHours`.
  if (options.maxHours !== undefined && options.maxHours > 0) {
    const floor = new Date(now.getTime() - options.maxHours * 3_600_000).toISOString()
    if (effectiveSince === '' || effectiveSince < floor) effectiveSince = floor
  }

  const all = readLedger(ledgerPath(root)) as Array<Record<string, unknown>>
  let events = all
  if (effectiveSince !== '') {
    events = all.filter((r) => typeof r['ts'] === 'string' && (r['ts'] as string) > effectiveSince)
  }
  const truncated = events.length > maxEvents
  const projected: ExtractLedgerEvent[] = events.slice(-maxEvents).map((r) => ({
    ts: String(r['ts'] ?? ''),
    ...(typeof r['actor'] === 'string' ? { actor: r['actor'] as string } : {}),
    ...(typeof r['action'] === 'string' ? { action: r['action'] as string } : {}),
    ...(typeof r['type'] === 'string' ? { type: r['type'] as string } : {}),
    ...(typeof r['id'] === 'string' ? { id: r['id'] as string } : {}),
    ...(typeof r['version'] === 'number' ? { version: r['version'] as number } : {}),
  }))

  const entries = listEntries(root, { includeSoftRemoved: false }).map((e) => ({
    id: e.frontmatter.id,
    type: e.frontmatter.type,
    status: e.frontmatter.status,
    version: e.frontmatter.version,
    title: e.frontmatter.title,
    summary: e.frontmatter.summary,
    updated: e.frontmatter.updated ?? '',
    tags: e.frontmatter.tags,
  }))

  const proposals = listProposals(root)
  const activeProposals = proposals.filter((proposal) => !isProposalDeferred(proposal))
  const deferredProposals = proposals.filter((proposal) => isProposalDeferred(proposal))

  return {
    since: effectiveSince,
    now: nowIso,
    ledgerEvents: projected,
    truncated,
    entries,
    pendingTitles: activeProposals.map((p) => p.frontmatter.title),
    deferred: deferredProposals.map((p) => ({      id: p.id,
      type: p.frontmatter.type,
      title: p.frontmatter.title,
      summary: p.frontmatter.summary,
      origin: typeof p.frontmatter.extra['origin'] === 'string' ? (p.frontmatter.extra['origin'] as string) : null,
      reason: typeof p.frontmatter.extra['defer_reason'] === 'string' ? (p.frontmatter.extra['defer_reason'] as string) : '',
      until: typeof p.frontmatter.extra['defer_until'] === 'string' ? (p.frontmatter.extra['defer_until'] as string) : null,
      sourceRefs: typeof p.frontmatter.extra['source_refs'] === 'string' ? (p.frontmatter.extra['source_refs'] as string) : '',
    })),
    repair: options.repair ?? [],
    instruction:
      'Distill REUSABLE, host-agnostic knowledge from ledgerEvents. Generalize environment-specific flows ' +
      '(parameters -> placeholders, per-env details -> a dedicated section). Submit each proposal with the ' +
      'host `memory_propose` tool (MCP / DSH) carrying origin="distill" and originId=<RUN-id>; use supersedes ' +
      'to re-extract an existing entry instead of duplicating. Run `memhub curate` first and let duplicate/merge ' +
      'rows decide supersedes vs a new entry. Never re-propose something already in entries. `deferred` entries ' +
      'are REFERENCE ONLY (待确认, not accepted knowledge): use them to avoid duplicates / borrow context, never ' +
      'as facts and never re-propose them verbatim. If `repair` is non-empty, this is a REPAIR run: ' +
      'the previous batch was rejected/rolled back; address the feedback explicitly, do not repeat the rejected ' +
      'titles, and use supersedes when correcting an entry that already exists. Finish the run with `memhub distill run finish` (that advances ' +
      'the watermark) — never `memhub propose` (no such command).' +
      (options.instructionExtra !== undefined && options.instructionExtra !== ''
        ? `\n${options.instructionExtra}`
        : ''),
  }
}
