import type { DistillConfig, RepairRequest } from 'agent-memory-hub'

/**
 * Mirror the hub's schedule config into a real DSH `schedule` task.
 *
 * Division of labour (ADR-0031): the hub owns the config, the run record and
 * the review queue; DSH owns "wake a session up". The prompt points the agent
 * at the `memory_distill` tool and the `memory-distill` skill, so the run works
 * without assuming a `memhub` binary on PATH.
 *
 * A model is only bindable when the task uses `new_once`: DSH reserves the
 * session id at create time, which lets `agent/created` call
 * `agent.model.select()` before the first step. With a fresh session per run
 * (`new`) the id is not known in advance, so the model is left to the host
 * default and the panel says so.
 */

export interface ScheduleTask {
  id: string
  title: string
  status?: string
  kind?: string
  prompt?: string
  time?: string
  timeZone?: string
  weekdays?: number[]
  everySeconds?: number
  target?: {
    kind?: string
    sessionId?: string
    create?: { cwd?: string; agentPreset?: string }
  }
}

export interface ScheduleService {
  list(request?: { limit?: number; offset?: number; active?: boolean }): Promise<{ items: ScheduleTask[]; total?: number }>
  create(request: Record<string, unknown>, actorSessionId?: string): Promise<ScheduleTask>
  edit(request: Record<string, unknown>): Promise<unknown>
}

export interface DistillScheduleReport {
  at: string
  title: string
  action: 'created' | 'updated' | 'kept' | 'removed' | 'disabled' | 'error'
  taskId?: string
  timing?: string
  target?: string
  model?: string
  error?: string
}

export interface DistillScheduleResult {
  report: DistillScheduleReport
  /** sessionId → model, for `agent/created` binding. */
  reserved: Map<string, { provider: string; model: string; reasoningEffort?: string }>
}

const WEEKDAY: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 }

function hash(input: string): string {
  let h = 5381
  for (let i = 0; i < input.length; i += 1) h = ((h << 5) + h + input.charCodeAt(i)) >>> 0
  return h.toString(36)
}

export function distillTaskTitle(root: string): string {
  const name = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? 'hub'
  return `memhub:distill:${hash(root)}:${name}`
}

function hostTime(at: string | undefined): string {
  const time = at ?? '09:00'
  return time.length === 5 ? `${time}:00` : time
}

function timingOf(config: DistillConfig): Record<string, unknown> {
  const time = hostTime(config.schedule.at)
  const tz = config.schedule.timezone
  if (config.schedule.mode === 'interval') {
    return {
      kind: 'every',
      every_seconds: Math.max(60, Math.round((config.schedule.intervalHours ?? 24) * 3600)),
    }
  }
  if (config.schedule.mode === 'weekly') {
    const weekdays = (config.schedule.days ?? ['MO']).map((d) => WEEKDAY[d] ?? 1)
    return { kind: 'weekly', weekly: { time, time_zone: tz, weekdays } }
  }
  return { kind: 'daily', daily: { time, time_zone: tz } }
}

function timingLabel(timing: Record<string, unknown>): string {
  const kind = String(timing['kind'])
  if (kind === 'daily') {
    const daily = timing['daily'] as { time?: string; time_zone?: string }
    return `daily ${daily.time ?? ''} ${daily.time_zone ?? ''}`.trim()
  }
  if (kind === 'weekly') {
    const weekly = timing['weekly'] as { time?: string; time_zone?: string; weekdays?: number[] }
    return `weekly ${(weekly.weekdays ?? []).join(',')} ${weekly.time ?? ''} ${weekly.time_zone ?? ''}`.trim()
  }
  if (kind === 'every') return `every ${String(timing['every_seconds'] ?? 0)}s`
  return kind
}

function taskTiming(task: ScheduleTask): Record<string, unknown> {
  if (task.kind === 'daily' && task.time !== undefined) {
    return { kind: 'daily', daily: { time: task.time, time_zone: task.timeZone ?? '' } }
  }
  if (task.kind === 'weekly' && task.time !== undefined) {
    return { kind: 'weekly', weekly: { time: task.time, time_zone: task.timeZone ?? '', weekdays: task.weekdays ?? [] } }
  }
  if (task.kind === 'every' && typeof task.everySeconds === 'number') {
    return { kind: 'every', every_seconds: task.everySeconds }
  }
  return { kind: task.kind ?? 'unknown' }
}

function sameTiming(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return timingLabel(a) === timingLabel(b)
}

function targetOf(config: DistillConfig, root: string): Record<string, unknown> {
  const create = { cwd: root }
  return config.model !== null ? { kind: 'new_once', create } : { kind: 'new', create }
}

function targetMatches(task: ScheduleTask, desired: Record<string, unknown>): boolean {
  const kind = String(desired['kind'])
  if (task.target?.kind !== kind) return false
  const desiredCwd = (desired['create'] as { cwd?: string }).cwd ?? ''
  return (task.target.create?.cwd ?? '') === desiredCwd
}

function scopeLine(config: DistillConfig): string {
  const parts = [
    `destination=${config.scope.destination}${config.scope.domainId !== undefined ? ` (${config.scope.domainId})` : ''}`,
    config.scope.types.length > 0 ? `types=${config.scope.types.join(',')}` : 'types=all',
    config.scope.includeTags.length > 0 ? `includeTags=${config.scope.includeTags.join(',')}` : '',
    config.scope.excludeTags.length > 0 ? `excludeTags=${config.scope.excludeTags.join(',')}` : '',
  ]
  return parts.filter((p) => p !== '').join('；')
}

/** Deterministic run prompt. Every number comes from config, so the panel's
 * "what will happen at 09:00" explanation is literally the same text. */
export function distillPrompt(root: string, config: DistillConfig): string {
  const model = config.model !== null ? `${config.model.provider}/${config.model.model}${config.model.reasoningEffort !== undefined ? ` @${config.model.reasoningEffort}` : ''}` : '宿主默认'
  return [
    `[agent-memory-hub 定时蒸馏] 工作区：${root}`,
    `本轮只做记忆蒸馏萃取，不要扩展成其他任务。模型：${model}。`,
    '',
    '步骤：',
    '1. 调用 memory_distill({ action: "due" })。due=false 时用一句话说明原因并结束，不要空跑。',
    '2. 调用 memory_distill({ action: "start", trigger: "schedule" }) 开批次；再调用 memory_distill({ action: "material" }) 取材料。',
    '3. 加载 memory-distill skill 并按其流程执行；先跑 memory_distill({ action: "curate" }) 看 duplicate/merge/aging。',
    `4. 范围：${scopeLine(config)}。最多 ${config.batch.maxCandidates} 条候选；每条至少 ${config.thresholds.minEvidenceRefs} 条证据引用（含 ≤200 字原文）。`,
    '质量门（不满足就不提交）：',
    '• 先做 material.entryMergeGroups 的合并组，再处理 ledgerEvents；合并稿必须带 distilledFrom（该组全部 id）。',
    '• 每条 sourceRefs 至少一条 note: 原文引用（≤200 字）；没有证据不提交。',
    '• 对照 entries / pendingTitles / deferred / recentRejected 去重；修订既有条目用 supersedes。',
    '• 一条一结论、句句自含；禁止过程叙述、代码可直接推导的内容、一次性临时状态、敏感信息、空泛的正确废话。',
    '• 宁少勿滥；0 条是合法结果，必须如实汇报，绝不凑数或重复提交。',
    `5. 阈值：duplicate=${config.thresholds.duplicateSimilarity}、merge=${config.thresholds.mergeSimilarity}、aging=${config.thresholds.agingDays} 天。`,
    '6. 每条提案必须用 memory_propose 提交，并带 origin="distill"、originId=<runId>、sourceRefs；重复/再萃取用 supersedes。',
    '7. 绝不调用 memory_commit / 不直接写 knowledge/；所有候选进「蒸馏审核」等人工批准。',
    '8. 全部处理后调用 memory_distill({ action: "finish", runId, counts: {...} })；失败则 action:"fail" 并写明原因。',
    '9. 最后向用户汇报：runId、提案数、自检丢弃数、当前审核队列深度。',
  ].join('\n')
}

async function listAll(service: ScheduleService): Promise<ScheduleTask[]> {
  const items: ScheduleTask[] = []
  const limit = 100
  for (let offset = 0; offset < 1000; offset += limit) {
    const page = await service.list({ limit, offset })
    const pageItems = Array.isArray(page?.items) ? page.items : []
    items.push(...pageItems)
    const total = typeof page?.total === 'number' ? page.total : items.length
    if (pageItems.length < limit || items.length >= total) break
  }
  return items
}

/**
 * Idempotent reconcile: one owned task for this hub root. Disabled config
 * removes it; config changes update it in place so its run history survives.
 */
export async function reconcileDistillSchedule(
  service: ScheduleService,
  root: string,
  config: DistillConfig,
): Promise<DistillScheduleResult> {
  const title = distillTaskTitle(root)
  const prefix = title.slice(0, title.lastIndexOf(':') + 1)
  const existing = (await listAll(service)).filter(
    (task) => typeof task.title === 'string' && task.title.startsWith(prefix),
  )
  const reserved = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  const report: DistillScheduleReport = { at: new Date().toISOString(), title, action: 'kept' }

  if (!config.enabled) {
    for (const task of existing) {
      try {
        await service.edit({ id: task.id, action: 'delete' })
        report.action = 'disabled'
      } catch (error) {
        report.action = 'error'
        report.error = error instanceof Error ? error.message : String(error)
      }
    }
    // Keep reserved ids from any surviving task (deletion failure is visible).
    for (const task of existing) {
      if (task.target?.kind === 'new_once' && task.target.sessionId !== undefined && config.model !== null) {
        reserved.set(task.target.sessionId, config.model)
      }
    }
    return { report, reserved }
  }

  const timing = timingOf(config)
  const target = targetOf(config, root)
  const prompt = distillPrompt(root, config)
  const match = existing.find((task) => task.title === title) ?? existing[0]
  report.timing = timingLabel(timing)
  report.target = String(target['kind'])
  if (config.model !== null) report.model = `${config.model.provider}/${config.model.model}`

  try {
    if (match === undefined) {
      const created = await service.create({
        title,
        prompt,
        timing,
        target,
      })
      report.action = 'created'
      report.taskId = created.id
      if (created.target?.kind === 'new_once' && created.target.sessionId !== undefined && config.model !== null) {
        reserved.set(created.target.sessionId, config.model)
      }
    } else {
      report.taskId = match.id
      const needsUpdate =
        !sameTiming(taskTiming(match), timing) ||
        !targetMatches(match, target) ||
        match.prompt !== prompt ||
        (match.status !== undefined && match.status !== 'active')
      if (needsUpdate) {
        await service.edit({
          id: match.id,
          action: 'update',
          patch: { timing, target, prompt, active: true },
        })
        report.action = 'updated'
      }
      if (match.target?.kind === 'new_once' && match.target.sessionId !== undefined && config.model !== null) {
        reserved.set(match.target.sessionId, config.model)
      }
    }
    if (config.model !== null) {
      // Re-read so a freshly created new_once session id is always captured.
      for (const task of await listAll(service)) {
        if (task.title !== title) continue
        if (task.target?.kind === 'new_once' && task.target.sessionId !== undefined) {
          reserved.set(task.target.sessionId, config.model)
        }
      }
    }
  } catch (error) {
    report.action = 'error'
    report.error = error instanceof Error ? error.message : String(error)
  }
  return { report, reserved }
}

// ── automatic repair task ("this batch was not expected") ────────────────

export function repairTaskTitle(repairId: string): string {
  return `memhub:repair:${repairId}`
}

export function repairPrompt(root: string, config: DistillConfig, repair: RepairRequest): string {
  const rejected = (repair.rejectedProposals ?? []).map((p) => `- ${p.id} [${p.type}] ${p.title}`).join('\n') || '（无）'
  return [
    `[memhub 自动修复] 修复请求 ${repair.id}；目标批次 ${repair.targetRunId}`,
    `Hub：${root}`,
    `反馈：${repair.feedback}`,
    `被拒提案（不要重复）：\n${rejected}`,
    `已回滚条目：${repair.rolledBackIds.join(', ') || '（无）'}`,
    '',
    '这是修复运行，不是普通蒸馏：先读取反馈，明确上一批哪里不符合预期，再重新提炼。',
    '1. 调用 memory_distill({ action: "start", trigger: "repair", repairId: "' + repair.id + '" }) 开修复批次。',
    '2. 调用 memory_distill({ action: "material" })；material.repair 会带反馈、被拒标题与回滚清单。',
    '3. 按反馈修正：不要重复被拒绝的标题/结论；需要修正既有条目用 supersedes；范围/类型按 config.scope。',
    '4. 每条提案仍用 memory_propose，带 origin="distill"、originId=<新 runId>、sourceRefs；distilledFrom 列出被吸收的 L1。',
    '5. 全部处理完调用 memory_distill({ action: "finish", runId, counts: {...} })；失败用 fail。',
    '绝不批准/commit；候选进「蒸馏审核」，人工决定。',
  ].join('\n')
}

export interface RepairTaskReport {
  repairId: string
  action: 'created' | 'kept' | 'error'
  taskId?: string
  error?: string
}

/** Create one immediate one-shot task per pending repair request (or skip if
 * an active task with the same title already exists). */
export async function ensureRepairTasks(
  service: ScheduleService,
  root: string,
  config: DistillConfig,
  repairs: RepairRequest[],
): Promise<RepairTaskReport[]> {
  if (repairs.length === 0) return []
  const tasks = await listAll(service)
  const reports: RepairTaskReport[] = []
  for (const repair of repairs) {
    const title = repairTaskTitle(repair.id)
    const existing = tasks.find((task) => task.title === title)
    if (existing !== undefined && (existing.status === undefined || existing.status === 'active' || existing.status === 'paused')) {
      reports.push({ repairId: repair.id, action: 'kept', taskId: existing.id })
      continue
    }
    try {
      const created = await service.create({
        title,
        prompt: repairPrompt(root, config, repair),
        timing: { kind: 'at', at: new Date(Date.now() + 60_000).toISOString() },
        target: { kind: 'new', create: { cwd: root } },
      })
      reports.push({ repairId: repair.id, action: 'created', taskId: created.id })
    } catch (error) {
      reports.push({ repairId: repair.id, action: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return reports
}
