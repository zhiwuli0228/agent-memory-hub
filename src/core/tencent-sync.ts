/**
 * TencentDB 受控数据面同步（ADR-0035）。
 *
 * 路由（代码强制，不是文档）：
 * - 个人（scope.level=private，knowledge-private/）→ 私仓（user 隔离，user_id=<本人>）；
 * - 团队/部门共享层 → 公共仓（team 隔离，team_id=<团队>），**仅管理员 hub**（admin=true）；
 *   非管理员 hub 遇共享条目一律跳过并计入 skippedTeam，绝不推入腾讯。
 *
 * 机制：
 * - push：L0 conversation 消息（腾讯侧异步抽取为 L1/L2）；outbox 离线队列幂等重放；
 * - pull：拉取本人私仓 L1/L2 增量 → 生成本地 pending 候选（人批准后才入库）；
 * - 游标：records/tencent-state.json；outbox：records/tencent-outbox.jsonl。
 *
 * 单向权威：本地文件是事实源；腾讯是受控数据面。pull 产物永远是 candidate，
 * push 只追加消息、绝不删改腾讯数据。
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from './ledger.js'
import { createProposal, listEntries } from './store.js'
import { getTencentKey, readTencentConfig, type TencentSyncConfig } from './tencent-config.js'
import { TencentClient, TencentError, type TencentAtomicItem, type TencentScenarioEntry } from './tencent-client.js'
import type { KnowledgeType } from './types.js'

export type TencentTarget = 'private' | 'team'

export interface TencentSyncState {
  lastPullAt: string | null
  lastPushAt: string | null
  outboxPending: number
  lastError: string | null
  /** 已成功 push 的知识 id（去重）。 */
  pushedIds: string[]
  /** 已处理过的腾讯条目 id（atomic id / scenario path）。 */
  pulledIds: string[]
}

export interface TencentPushResult {
  ok: boolean
  pushed: number
  outboxed: number
  skippedTeam: number
  state: TencentSyncState
  error?: string
}

export interface TencentPullResult {
  ok: boolean
  pulled: number
  proposed: number
  skipped: number
  state: TencentSyncState
  error?: string
}

export interface TencentSyncStatus {
  enabled: boolean
  configured: boolean
  admin: boolean
  pushPersonal: boolean
  pushTeam: boolean
  /** false=手动推送（默认）｜true=实时推送（审核后自动触发）。 */
  autoPush: boolean
  url: string
  userId: string
  teamId: string
  state: TencentSyncState
  ping: { ok: boolean; total?: number; error?: string } | null
}

/** 一次推送/拉取的选择范围（面板/CLI 手动选择，类 git 提交）。 */
export interface TencentPushOptions {
  /** 推送通道：private=只私仓，team=只公共仓，all=两者（默认）。 */
  target?: 'private' | 'team' | 'all'
  /** 只推指定条目 id（KNO-xxx / DEC-xxx 等）；缺省 = 全部未推条目。 */
  ids?: string[]
  /** 触发来源：manual=一键推送（默认）｜auto=实时推送。 */
  mode?: 'manual' | 'auto'
}

/** 推送/拉取审计记录（records/tencent-push-log.jsonl，append-only，类 git 提交记录）。 */
export interface TencentLogRecord {
  at: string
  kind: 'push' | 'pull'
  mode: 'manual' | 'auto'
  target: string
  ids: string[]
  ok: boolean
  pushed?: number
  outboxed?: number
  skippedTeam?: number
  proposed?: number
  skipped?: number
  error?: string | null
}

const EMPTY_STATE: TencentSyncState = { lastPullAt: null, lastPushAt: null, outboxPending: 0, lastError: null, pushedIds: [], pulledIds: [] }

function statePath(root: string): string {
  return join(root, 'records', 'tencent-state.json')
}

function outboxPath(root: string): string {
  return join(root, 'records', 'tencent-outbox.jsonl')
}

function readState(root: string): TencentSyncState {
  const path = statePath(root)
  if (!existsSync(path)) return { ...EMPTY_STATE }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<TencentSyncState>
    return {
      lastPullAt: typeof parsed.lastPullAt === 'string' ? parsed.lastPullAt : null,
      lastPushAt: typeof parsed.lastPushAt === 'string' ? parsed.lastPushAt : null,
      outboxPending: Number.isFinite(parsed.outboxPending) ? Number(parsed.outboxPending) : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      pushedIds: Array.isArray(parsed.pushedIds) ? parsed.pushedIds.filter((id): id is string => typeof id === 'string') : [],
      pulledIds: Array.isArray(parsed.pulledIds) ? parsed.pulledIds.filter((id): id is string => typeof id === 'string') : [],
    }
  } catch {
    return { ...EMPTY_STATE }
  }
}

function writeState(root: string, state: TencentSyncState): void {
  atomicWrite(statePath(root), JSON.stringify(state, null, 2) + '\n')
}

interface OutboxEntry {
  op: 'push'
  id: string
  clientOpId: string
  target: TencentTarget
  scope: string
  title: string
  summary: string
  body: string
  at: string
}

function readOutbox(root: string): OutboxEntry[] {
  const path = outboxPath(root)
  if (!existsSync(path)) return []
  const raw = readFileSync(path, 'utf8')
  const entries: OutboxEntry[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      entries.push(JSON.parse(line) as OutboxEntry)
    } catch {
      // 损坏行跳过（可删可重建文件）。
    }
  }
  return entries
}

function appendOutbox(root: string, entry: OutboxEntry): void {
  appendFileSync(outboxPath(root), `${JSON.stringify(entry)}\n`, 'utf8')
}

function rewriteOutbox(root: string, entries: OutboxEntry[]): void {
  atomicWrite(outboxPath(root), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : ''))
}

function logPath(root: string): string {
  return join(root, 'records', 'tencent-push-log.jsonl')
}

/** append-only 审计记录（每次 push/pull 一条，类 git 提交记录）。 */
function appendLog(root: string, record: TencentLogRecord): void {
  try {
    appendFileSync(logPath(root), `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // 记录失败不影响主流程。
  }
}

/** 最近 N 条推送/拉取记录（新→旧）。 */
export function tencentLog(root: string, limit = 20): TencentLogRecord[] {
  const path = logPath(root)
  if (!existsSync(path)) return []
  const raw = readFileSync(path, 'utf8')
  const records: TencentLogRecord[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line) as TencentLogRecord)
    } catch {
      // 跳过损坏行。
    }
  }
  return records.slice(-limit).reverse()
}

function clientOpId(target: TencentTarget, id: string): string {
  return `${target}:${id}`
}

function sessionFor(target: TencentTarget, id: string): string {
  return `memhub-${target}-${id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60)}`
}

/**
 * push 消息正文：自然语句（不是元数据块）。腾讯 L1 抽取器由 LLM 判定
 * 「可记忆」——元数据式内容（【个人记忆】…摘要…来源…）被判定为
 * 不可记忆（l1-empty/empty_scenes，extracted=0）；自然陈述句能抽取
 * （云机实测 extracted=1）。
 */
function renderPushBody(entry: Pick<OutboxEntry, 'target' | 'scope' | 'title' | 'summary' | 'body' | 'id'>): string {
  const kind = entry.target === 'private' ? '个人' : '团队'
  const parts = [`记一条${kind}记忆：${entry.title}。`]
  if (entry.summary !== '') parts.push(`摘要：${entry.summary}。`)
  const body = entry.body.trim().slice(0, 4000)
  if (body !== '') parts.push(body)
  return parts.join('\n')
}

/** 助手应答：很短、不引入新事实，只为让腾讯 L1 抽取器产出场景；来源 id 在这里。 */
function renderAck(entry: Pick<OutboxEntry, 'id'>): string {
  return `已记录（来源 ${entry.id}，agent-memory-hub 按 ADR-0035 推送）。`
}

function formatScopeShort(scope: unknown): string {
  if (scope === null || typeof scope !== 'object') return 'unknown'
  const value = scope as { level?: string; workspaceId?: string; id?: string }
  if (value.level === 'global') return 'global'
  if (value.level === 'domain') return `domain:${value.id ?? '?'}`
  if (value.level === 'project') return `project:${value.workspaceId ?? '?'}`
  if (value.level === 'private') return 'private'
  return 'unknown'
}

/** 两个隔离 profile 的 client：私仓（user_id=<本人>）/ 公共仓（team_id=<团队>）。 */
function clientsFor(root: string): { privateClient: TencentClient | null; teamClient: TencentClient | null; config: TencentSyncConfig; key: string } | null {
  const config = readTencentConfig(root)
  const key = getTencentKey(root)
  if (!config.enabled) return null
  if (key === '') return null
  const base = { url: config.url, serviceId: config.serviceId, apiKey: key, agentId: config.agentId, taskId: '', timeoutMs: config.timeoutMs }
  return {
    privateClient: config.pushPersonal ? new TencentClient({ config: { ...base, teamId: '', userId: config.userId } }) : null,
    teamClient: config.admin && config.pushTeam ? new TencentClient({ config: { ...base, teamId: config.teamId, userId: '' } }) : null,
    config,
    key,
  }
}

/** 只读状态 + 连通性（异步 ping；未启用/未配 key 时 ping=null）。 */
export async function tencentStatus(root: string): Promise<TencentSyncStatus> {
  const config = readTencentConfig(root)
  const state = readState(root)
  const ready = clientsFor(root)
  let ping: TencentSyncStatus['ping'] = null
  if (ready !== null) {
    const client = ready.privateClient ?? ready.teamClient
    if (client !== null) {
      try {
        const result = await client.ping()
        ping = { ok: true, total: result.total }
      } catch (error) {
        ping = { ok: false, error: (error as Error).message }
      }
    }
  }
  return {
    enabled: config.enabled,
    configured: ready !== null,
    admin: config.admin,
    pushPersonal: config.pushPersonal,
    pushTeam: config.pushTeam,
    autoPush: config.autoPush,
    url: config.url,
    userId: config.userId,
    teamId: config.teamId,
    state,
    ping,
  }
}

/** 把本地知识 push 到腾讯（个人→私仓；共享层→公共仓，仅 admin）。幂等、outbox 兜底。 */
export async function tencentPush(root: string, options: TencentPushOptions = {}): Promise<TencentPushResult> {
  const mode = options.mode ?? 'manual'
  const targetFilter = options.target ?? 'all'
  const idsFilter = options.ids !== undefined && options.ids.length > 0 ? new Set(options.ids) : null
  const ready = clientsFor(root)
  if (ready === null) {
    const config = readTencentConfig(root)
    const error = !config.enabled ? 'tencent sync disabled' : 'tencent user_key not configured'
    const result = { ok: false, pushed: 0, outboxed: 0, skippedTeam: 0, state: readState(root), error }
    appendLog(root, { at: new Date().toISOString(), kind: 'push', mode, target: targetFilter, ids: [], ok: false, error })
    return result
  }
  const { privateClient, teamClient, config } = ready
  const state = readState(root)
  const pushedSet = new Set(state.pushedIds)
  let pushed = 0
  let outboxed = 0
  let skippedTeam = 0
  const errors: string[] = []
  const attempted: string[] = []

  try {
    // 1) 重放 outbox（幂等，按各自目标隔离；只重放本次选择范围内的通道/条目）。
    const remaining: OutboxEntry[] = []
    for (const entry of readOutbox(root)) {
      if (targetFilter !== 'all' && entry.target !== targetFilter) {
        remaining.push(entry)
        continue
      }
      if (idsFilter !== null && !idsFilter.has(entry.id)) {
        remaining.push(entry)
        continue
      }
      const client = entry.target === 'private' ? privateClient : teamClient
      if (client === null) {
        // 目标通道被关闭（如取消 pushPersonal）→ 保留在 outbox 不丢。
        remaining.push(entry)
        continue
      }
      attempted.push(entry.id)
      try {
        await client.addConversationTurn(sessionFor(entry.target, entry.id), renderPushBody(entry), renderAck(entry))
        pushed += 1
        pushedSet.add(entry.id)
      } catch (error) {
        remaining.push(entry)
        outboxed += 1
        errors.push(`outbox ${entry.id}: ${(error as Error).message}`)
      }
    }
    rewriteOutbox(root, remaining)

    // 2) 新条目：门禁路由（ADR-0035）+ 手动选择范围。
    for (const entry of listEntries(root)) {
      const isPrivate = entry.frontmatter.scope.level === 'private'
      const target: TencentTarget = isPrivate ? 'private' : 'team'
      if (targetFilter !== 'all' && target !== targetFilter) continue
      if (idsFilter !== null && !idsFilter.has(entry.frontmatter.id)) continue
      if (target === 'private' && !config.pushPersonal) continue
      if (target === 'team' && !(config.admin && config.pushTeam)) {
        // 非管理员（或未开团队推送）：共享层绝不进腾讯。
        skippedTeam += 1
        continue
      }
      if (pushedSet.has(entry.frontmatter.id)) continue
      const client = target === 'private' ? privateClient : teamClient
      if (client === null) {
        skippedTeam += 1
        continue
      }
      const op: OutboxEntry = {
        op: 'push',
        id: entry.frontmatter.id,
        clientOpId: clientOpId(target, entry.frontmatter.id),
        target,
        scope: formatScopeShort(entry.frontmatter.scope),
        title: entry.frontmatter.title,
        summary: entry.frontmatter.summary,
        body: entry.body,
        at: new Date().toISOString(),
      }
      attempted.push(entry.frontmatter.id)
      try {
        await client.addConversationTurn(sessionFor(target, entry.frontmatter.id), renderPushBody(op), renderAck(op))
        pushed += 1
        pushedSet.add(entry.frontmatter.id)
      } catch (error) {
        appendOutbox(root, op)
        outboxed += 1
        errors.push(`${target} ${entry.frontmatter.id}: ${(error as Error).message}`)
      }
    }

    // 3) 落状态 + 审计记录。
    state.lastPushAt = new Date().toISOString()
    state.outboxPending = readOutbox(root).length
    state.pushedIds = [...pushedSet].slice(-2000)
    state.lastError = errors.length > 0 ? `push ${errors.length} item(s) failed: ${errors[0]}` : null
    writeState(root, state)
    const ok = errors.length === 0
    appendLog(root, {
      at: state.lastPushAt ?? new Date().toISOString(),
      kind: 'push',
      mode,
      target: targetFilter,
      ids: attempted,
      ok,
      pushed,
      outboxed,
      skippedTeam,
      error: errors.length > 0 ? errors[0] : null,
    })
  } catch (error) {
    state.lastError = `push failed: ${(error as Error).message}`
    writeState(root, state)
    appendLog(root, { at: new Date().toISOString(), kind: 'push', mode, target: targetFilter, ids: attempted, ok: false, pushed, outboxed, skippedTeam, error: (error as Error).message })
    if (error instanceof TencentError) return { ok: false, pushed, outboxed, skippedTeam, state, error: error.message }
    throw error
  }
  return { ok: true, pushed, outboxed, skippedTeam, state }
}

/** 拉取本人私仓 L1/L2 增量 → 生成本地 pending 候选（人批准后才入库）。 */
export async function tencentPull(root: string, pullLimit = 50): Promise<TencentPullResult> {
  const ready = clientsFor(root)
  if (ready === null || ready.privateClient === null) {
    const config = readTencentConfig(root)
    const error = !config.enabled ? 'tencent sync disabled' : !config.pushPersonal ? 'personal push channel disabled' : 'tencent user_key not configured'
    return { ok: false, pulled: 0, proposed: 0, skipped: 0, state: readState(root), error }
  }
  const client = ready.privateClient
  const state = readState(root)
  const processed = new Set(state.pulledIds)
  let pulled = 0
  let proposed = 0
  let skipped = 0
  const errors: string[] = []

  const proposeCandidate = (input: {
    type: KnowledgeType
    scope: { level: 'private' }
    title: string
    summary: string
    body: string
    sourceRefs: string[]
    tags: string[]
  }): string => {
    const created = createProposal(
      root,
      { ...input, sourceRefs: input.sourceRefs },
      {
        readSequences,
        writeSequences,
        appendLedger: (r, record) => appendLedger(ledgerPath(r), record),
      },
    )
    return created.id
  }

  try {
    const atomics: TencentAtomicItem[] = []
    const scenarios: TencentScenarioEntry[] = []
    try {
      atomics.push(...(await client.listAtomics(pullLimit)))
    } catch (error) {
      errors.push(`listAtomics: ${(error as Error).message}`)
    }
    try {
      scenarios.push(...(await client.listScenarios()))
    } catch (error) {
      errors.push(`listScenarios: ${(error as Error).message}`)
    }
    pulled = atomics.length + scenarios.length

    for (const atomic of atomics) {
      if (processed.has(atomic.id)) {
        skipped += 1
        continue
      }
      const content = atomic.content.trim()
      const title = content.slice(0, 60).replace(/\s+/g, ' ').replace(/[。；;,.!?]+$/, '')
      const summary = content.length > 220 ? `${content.slice(0, 217)}…` : content
      try {
        proposeCandidate({
          type: (atomic.type === 'persona' ? 'persona' : atomic.type === 'instruction' ? 'instruction' : 'knowledge') as KnowledgeType,
          scope: { level: 'private' },
          title: title === '' ? `腾讯私仓记忆 ${atomic.id}` : title,
          summary,
          body: `# ${title}\n\n> 来源：腾讯 Agent Memory 私仓自动抽取（atomic ${atomic.id}）\n\n${content}`,
          sourceRefs: [`note:tencent:${atomic.id}`],
          tags: ['tencent', `t:${atomic.type}`],
        })
        proposed += 1
        processed.add(atomic.id)
      } catch (error) {
        skipped += 1
        errors.push(`atomic ${atomic.id}: ${(error as Error).message}`)
      }
    }

    for (const scenario of scenarios) {
      if (processed.has(`scenario:${scenario.path}`)) {
        skipped += 1
        continue
      }
      try {
        const content = await client.readScenario(scenario.path).catch(() => '')
        proposeCandidate({
          type: 'process',
          scope: { level: 'private' },
          title: `场景：${scenario.path}`,
          summary: scenario.summary,
          body: `# 场景：${scenario.path}\n\n> 来源：腾讯 Agent Memory 私仓 L2 场景（自动归纳）\n\n${content}`,
          sourceRefs: [`note:tencent:scenario:${scenario.path}`],
          tags: ['tencent', 'scenario'],
        })
        proposed += 1
        processed.add(`scenario:${scenario.path}`)
      } catch (error) {
        skipped += 1
        errors.push(`scenario ${scenario.path}: ${(error as Error).message}`)
      }
    }

    state.lastPullAt = new Date().toISOString()
    state.pulledIds = [...processed].slice(-2000)
    state.lastError = errors.length > 0 ? `pull ${errors.length} item(s) failed: ${errors[0]}` : null
    writeState(root, state)
    appendLog(root, {
      at: state.lastPullAt ?? new Date().toISOString(),
      kind: 'pull',
      mode: 'manual',
      target: 'private',
      ids: [],
      ok: errors.length === 0,
      proposed,
      skipped,
      error: errors.length > 0 ? errors[0] : null,
    })
  } catch (error) {
    state.lastError = `pull failed: ${(error as Error).message}`
    writeState(root, state)
    appendLog(root, { at: new Date().toISOString(), kind: 'pull', mode: 'manual', target: 'private', ids: [], ok: false, proposed, skipped, error: (error as Error).message })
    if (error instanceof TencentError) return { ok: false, pulled, proposed, skipped, state, error: error.message }
    throw error
  }
  return { ok: true, pulled, proposed, skipped, state }
}

/**
 * 实时推送（写路径/定时器用）：**默认不推** —— 只有配置了 autoPush=true
 * （实时推送开关）才触发；手动模式下审核后由用户一键推送。失败只记状态不抛异常。
 */
export function tencentPushAsync(root: string): void {
  const config = readTencentConfig(root)
  if (!config.enabled || !config.autoPush) return
  void tencentPush(root, { mode: 'auto' }).catch(() => {
    // 网络/配置失败已写入 tencent-state.json 与 push-log；下一次触发再试。
  })
}
