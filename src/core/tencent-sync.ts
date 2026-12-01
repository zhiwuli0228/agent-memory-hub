/**
 * TencentDB 受控数据面同步（ADR-0035，v0.1.94 镜像模式）。
 *
 * 路由（代码强制，不是文档）：
 * - 个人（scope.level=private，knowledge-private/）→ 私仓（user 隔离，user_id=<本人>）；
 * - 团队/部门共享层 → 公共仓（team 隔离，team_id=<团队>），**仅管理员 hub**（admin=true）；
 *   非管理员 hub 遇共享条目一律跳过并计入 skippedTeam，绝不推入腾讯。
 *
 * 机制（本地为准，零抽取）：
 * - push：只镜像本地**已审核的 L3 核心知识**（layer=L3 / layer_role=core），按通道
 *   （私仓/公共仓）渲染成一份「核心镜像」文档，用官方唯一可直写通道
 *   `/v3/core/write` 整份覆盖写入（每个作用域一份文件、版本递增）；L1/L2 不进腾讯，
 *   不做对话写入、不依赖腾讯侧 LLM 抽取。内容确定（不含时间戳）→ 哈希不变即跳过（幂等）。
 * - pull：读回私仓核心镜像（`/v3/core/read`），按 `## <id>` 解析条目，本地没有且
 *   未处理过的 → 生成 pending 候选（人批准后才入库），支撑多机场景同步。
 * - 游标：records/tencent-state.json（mirrorHashes + pulledIds）；失败进 outbox 幂等重放。
 *
 * 单向权威：本地文件是事实源；腾讯是受控中转存储。pull 产物永远是 candidate，
 * push 只覆盖写入镜像文档、绝不删改其它腾讯数据。
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from './ledger.js'
import { memoryLayer } from './layers.js'
import { createProposal, listEntries } from './store.js'
import { getTencentKey, readTencentConfig, type TencentSyncConfig } from './tencent-config.js'
import { TencentClient, TencentError } from './tencent-client.js'
import type { KnowledgeType, ParsedKnowledgeFile } from './types.js'

export type TencentTarget = 'private' | 'team'

export interface TencentSyncState {
  lastPullAt: string | null
  lastPushAt: string | null
  outboxPending: number
  lastError: string | null
  /** 已成功写入的镜像内容哈希（按通道），内容不变即跳过（幂等）。 */
  mirrorHashes: Partial<Record<TencentTarget, string>>
  /** 已处理过的镜像条目 id（pull 去重）。 */
  pulledIds: string[]
  /** 兼容旧字段（旧版按条目 push 的记录），仅保留读取。 */
  pushedIds: string[]
}

export interface TencentPushResult {
  ok: boolean
  /** 成功写入的镜像数（0/1/2 个通道）。 */
  pushed: number
  /** 本次镜像包含的 L3 核心条目数（两个通道之和）。 */
  entries: number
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

/** 一次推送的选择范围（面板/CLI 手动选择，类 git 提交）。 */
export interface TencentPushOptions {
  /** 推送通道：private=只私仓，team=只公共仓，all=两者（默认）。 */
  target?: 'private' | 'team' | 'all'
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
  entries?: number
  outboxed?: number
  skippedTeam?: number
  proposed?: number
  pulled?: number
  skipped?: number
  error?: string | null
}

const EMPTY_STATE: TencentSyncState = {
  lastPullAt: null,
  lastPushAt: null,
  outboxPending: 0,
  lastError: null,
  mirrorHashes: {},
  pulledIds: [],
  pushedIds: [],
}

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
    const hashes: Partial<Record<TencentTarget, string>> = {}
    const rawHashes = parsed.mirrorHashes
    if (rawHashes !== null && typeof rawHashes === 'object') {
      for (const key of ['private', 'team'] as const) {
        const value = (rawHashes as Record<string, unknown>)[key]
        if (typeof value === 'string') hashes[key] = value
      }
    }
    return {
      lastPullAt: typeof parsed.lastPullAt === 'string' ? parsed.lastPullAt : null,
      lastPushAt: typeof parsed.lastPushAt === 'string' ? parsed.lastPushAt : null,
      outboxPending: Number.isFinite(parsed.outboxPending) ? Number(parsed.outboxPending) : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      mirrorHashes: hashes,
      pulledIds: Array.isArray(parsed.pulledIds) ? parsed.pulledIds.filter((id): id is string => typeof id === 'string') : [],
      pushedIds: Array.isArray(parsed.pushedIds) ? parsed.pushedIds.filter((id): id is string => typeof id === 'string') : [],
    }
  } catch {
    return { ...EMPTY_STATE }
  }
}

function writeState(root: string, state: TencentSyncState): void {
  atomicWrite(statePath(root), JSON.stringify(state, null, 2) + '\n')
}

interface OutboxEntry {
  op: 'mirror'
  target: TencentTarget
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

function isPrivate(entry: ParsedKnowledgeFile): boolean {
  return entry.frontmatter.scope.level === 'private'
}

function formatScopeShort(scope: ParsedKnowledgeFile['frontmatter']['scope']): string {
  if (scope.level === 'global') return 'global'
  if (scope.level === 'domain') return `domain:${scope.domainId ?? '?'}`
  if (scope.level === 'project') return `project:${scope.workspaceId ?? '?'}`
  return 'private'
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

/* ------------------------------------------------------------------ *
 * 核心镜像（L3）渲染 / 解析
 * ------------------------------------------------------------------ */

const MIRROR_VERSION = 1

/**
 * 渲染某通道的 L3 核心镜像文档。只含本地已审核的 L3 条目
 * （layer=L3 / layer_role=core），按 id 排序；内容确定、不含运行时间戳，
 * 保证「条目未变 → 内容不变 → 哈希不变 → 幂等跳过」。
 */
export function renderCoreMirror(root: string, target: TencentTarget): { content: string; count: number } {
  const entries = listEntries(root)
    .filter((e) => memoryLayer(e.frontmatter) === 'L3')
    .filter((e) => (target === 'private' ? isPrivate(e) : !isPrivate(e)))
    .sort((a, b) => a.frontmatter.id.localeCompare(b.frontmatter.id))
  const kind = target === 'private' ? '私仓' : '公共仓'
  const scopeLabel = target === 'private' ? '个人知识' : '团队/部门共享知识'
  const lines = [
    `# agent-memory-hub 核心镜像 v${MIRROR_VERSION}（${kind} · ${scopeLabel}）`,
    '',
    `> 本地为准：本文件由 agent-memory-hub 本地 hub 的 L3 核心知识生成并整份覆盖写入；不包含对话与抽取内容。`,
    `> 条目数：${entries.length}`,
    '',
  ]
  for (const entry of entries) {
    const fm = entry.frontmatter
    lines.push(
      `## ${fm.id}`,
      `- type: ${fm.type}`,
      `- title: ${fm.title.replace(/\n/g, ' ')}`,
      `- summary: ${fm.summary.replace(/\n/g, ' ')}`,
      `- tags: ${fm.tags.join(', ')}`,
      `- scope: ${formatScopeShort(fm.scope)}`,
      `- updated: ${fm.updated ?? ''}`,
      '',
      entry.body.trim(),
      '',
    )
  }
  return { content: lines.join('\n'), count: entries.length }
}

function mirrorHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

/** 解析镜像文档：按 `## <ID>` 分节，识别已知 meta 行，其余为正文。 */
export function parseCoreMirror(content: string): Array<{ id: string; type: KnowledgeType; title: string; summary: string; body: string; tags: string[] }> {
  const items: Array<{ id: string; type: KnowledgeType; title: string; summary: string; body: string; tags: string[] }> = []
  if (content.trim() === '') return items
  const sectionRe = /^## ([A-Z]{2,4}-\d+)\s*$/
  const metaKeys = new Set(['type', 'title', 'summary', 'tags', 'scope', 'updated'])
  let current: { id: string; meta: Record<string, string>; bodyLines: string[] } | null = null
  const flush = (): void => {
    if (current === null) return
    const body = current.bodyLines.join('\n').trim()
    const typeRaw = current.meta['type']
    const type: KnowledgeType = typeRaw === 'decision' || typeRaw === 'constraint' || typeRaw === 'knowledge' || typeRaw === 'api-catalog' || typeRaw === 'process' || typeRaw === 'open-questions' || typeRaw === 'runtime-base' || typeRaw === 'playbooks' || typeRaw === 'assets' ? typeRaw : 'knowledge'
    items.push({
      id: current.id,
      type,
      title: (current.meta['title'] ?? current.id).trim(),
      summary: (current.meta['summary'] ?? '').trim(),
      tags: (current.meta['tags'] ?? '').split(',').map((t) => t.trim()).filter((t) => t !== ''),
      body,
    })
  }
  for (const line of content.split('\n')) {
    const section = sectionRe.exec(line)
    if (section !== null && section[1] !== undefined) {
      flush()
      current = { id: section[1], meta: {}, bodyLines: [] }
      continue
    }
    if (current === null) continue
    const meta = /^- ([a-z_]+):\s?(.*)$/.exec(line)
    const key = meta?.[1]
    const value = meta?.[2]
    if (key !== undefined && value !== undefined && metaKeys.has(key)) {
      current.meta[key] = value
      continue
    }
    current.bodyLines.push(line)
  }
  flush()
  return items
}

/* ------------------------------------------------------------------ *
 * push：L3 核心镜像 → /v3/core/write（整份覆盖，哈希幂等）
 * ------------------------------------------------------------------ */

/** 把本地已审核的 L3 核心知识镜像到腾讯（个人→私仓；共享层→公共仓，仅 admin）。幂等、outbox 兜底。 */
export async function tencentPush(root: string, options: TencentPushOptions = {}): Promise<TencentPushResult> {
  const mode = options.mode ?? 'manual'
  const targetFilter = options.target ?? 'all'
  const ready = clientsFor(root)
  if (ready === null) {
    const config = readTencentConfig(root)
    const error = !config.enabled ? 'tencent sync disabled' : 'tencent user_key not configured'
    const result = { ok: false, pushed: 0, entries: 0, outboxed: 0, skippedTeam: 0, state: readState(root), error }
    appendLog(root, { at: new Date().toISOString(), kind: 'push', mode, target: targetFilter, ids: [], ok: false, error })
    return result
  }
  const { privateClient, teamClient, config } = ready
  const state = readState(root)
  let pushed = 0
  let entries = 0
  let outboxed = 0
  let skippedTeam = 0
  const errors: string[] = []
  const attempted: string[] = []

  const writeMirror = async (target: TencentTarget, client: TencentClient): Promise<boolean> => {
    const mirror = renderCoreMirror(root, target)
    entries += mirror.count
    attempted.push(`mirror:${target}`)
    const hash = mirrorHash(mirror.content)
    if (state.mirrorHashes[target] === hash) return false // 内容未变，幂等跳过
    await client.coreWrite(mirror.content)
    state.mirrorHashes[target] = hash
    return true
  }

  try {
    // 1) 重放 outbox（幂等：镜像重渲染后与已记录哈希相同则视为已成功，直接出队）。
    const remaining: OutboxEntry[] = []
    for (const entry of readOutbox(root)) {
      if (targetFilter !== 'all' && entry.target !== targetFilter) {
        remaining.push(entry)
        continue
      }
      const client = entry.target === 'private' ? privateClient : teamClient
      if (client === null) {
        // 目标通道被关闭（如取消 pushPersonal）→ 保留在 outbox 不丢。
        remaining.push(entry)
        continue
      }
      try {
        const mirror = renderCoreMirror(root, entry.target)
        entries += mirror.count
        const hash = mirrorHash(mirror.content)
        if (state.mirrorHashes[entry.target] !== hash) {
          await client.coreWrite(mirror.content)
          state.mirrorHashes[entry.target] = hash
        }
        pushed += 1
      } catch (error) {
        remaining.push(entry)
        outboxed += 1
        errors.push(`outbox ${entry.target}: ${(error as Error).message}`)
      }
    }
    rewriteOutbox(root, remaining)

    // 2) 新镜像：门禁路由（ADR-0035）+ 手动选择范围。只镜像 L3 核心（本地为准，零抽取）。
    for (const target of ['private', 'team'] as const) {
      if (targetFilter !== 'all' && target !== targetFilter) continue
      const client = target === 'private' ? privateClient : teamClient
      const mirror = renderCoreMirror(root, target)
      if (target === 'private' && !config.pushPersonal) continue
      if (target === 'team' && !(config.admin && config.pushTeam)) {
        // 非管理员（或未开团队推送）：共享层绝不进腾讯。
        skippedTeam += mirror.count
        continue
      }
      if (client === null) {
        skippedTeam += mirror.count
        continue
      }
      // 空镜像（无 L3 条目）：从未推过则跳过；推过则写空内容以清空远端。
      if (mirror.count === 0 && state.mirrorHashes[target] === undefined) continue
      try {
        if (await writeMirror(target, client)) pushed += 1
      } catch (error) {
        appendOutbox(root, { op: 'mirror', target, at: new Date().toISOString() })
        outboxed += 1
        errors.push(`${target} mirror: ${(error as Error).message}`)
      }
    }

    // 3) 落状态 + 审计记录。
    state.lastPushAt = new Date().toISOString()
    state.outboxPending = readOutbox(root).length
    state.lastError = errors.length > 0 ? `push ${errors.length} mirror(s) failed: ${errors[0]}` : null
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
      entries,
      outboxed,
      skippedTeam,
      error: errors.length > 0 ? errors[0] : null,
    })
  } catch (error) {
    state.lastError = `push failed: ${(error as Error).message}`
    writeState(root, state)
    appendLog(root, { at: new Date().toISOString(), kind: 'push', mode, target: targetFilter, ids: attempted, ok: false, pushed, entries, outboxed, skippedTeam, error: (error as Error).message })
    if (error instanceof TencentError) return { ok: false, pushed, entries, outboxed, skippedTeam, state, error: error.message }
    throw error
  }
  return { ok: true, pushed, entries, outboxed, skippedTeam, state }
}

/* ------------------------------------------------------------------ *
 * pull：读回私仓核心镜像 → 本地没有的条目生成 pending 候选（多机同步）
 * ------------------------------------------------------------------ */

/** 拉取本人私仓 L3 核心镜像增量 → 生成本地 pending 候选（人批准后才入库）。 */
export async function tencentPull(root: string): Promise<TencentPullResult> {
  const ready = clientsFor(root)
  if (ready === null || ready.privateClient === null) {
    const config = readTencentConfig(root)
    const error = !config.enabled ? 'tencent sync disabled' : !config.pushPersonal ? 'personal push channel disabled' : 'tencent user_key not configured'
    return { ok: false, pulled: 0, proposed: 0, skipped: 0, state: readState(root), error }
  }
  const client = ready.privateClient
  const state = readState(root)
  const localIds = new Set(listEntries(root).map((e) => e.frontmatter.id))
  const processed = new Set(state.pulledIds)
  let pulled = 0
  let proposed = 0
  let skipped = 0
  const errors: string[] = []
  const attempted: string[] = []

  try {
    const content = await client.coreRead()
    const items = parseCoreMirror(content)
    pulled = items.length
    for (const item of items) {
      attempted.push(item.id)
      if (localIds.has(item.id)) {
        skipped += 1
        continue
      }
      if (processed.has(item.id)) {
        skipped += 1
        continue
      }
      const title = item.title === '' ? `腾讯核心镜像 ${item.id}` : item.title
      try {
        createProposal(
          root,
          {
            type: item.type,
            scope: { level: 'private' },
            title,
            summary: item.summary,
            body: `# ${title}\n\n> 来源：腾讯 Agent Memory 私仓 L3 核心镜像（${item.id}，多机同步候选）\n\n${item.body}`,
            sourceRefs: [`note:tencent-core:${item.id}`],
            tags: item.tags.includes('tencent') ? item.tags : [...item.tags, 'tencent', 'core'],
          },
          {
            readSequences,
            writeSequences,
            appendLedger: (r, record) => appendLedger(ledgerPath(r), record),
          },
        )
        proposed += 1
        processed.add(item.id)
      } catch (error) {
        skipped += 1
        errors.push(`${item.id}: ${(error as Error).message}`)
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
      ids: attempted,
      ok: errors.length === 0,
      pulled,
      proposed,
      skipped,
      error: errors.length > 0 ? errors[0] : null,
    })
  } catch (error) {
    state.lastError = `pull failed: ${(error as Error).message}`
    writeState(root, state)
    appendLog(root, { at: new Date().toISOString(), kind: 'pull', mode: 'manual', target: 'private', ids: attempted, ok: false, pulled, proposed, skipped, error: (error as Error).message })
    if (error instanceof TencentError) return { ok: false, pulled, proposed, skipped, state, error: error.message }
    throw error
  }
  return { ok: true, pulled, proposed, skipped, state }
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
