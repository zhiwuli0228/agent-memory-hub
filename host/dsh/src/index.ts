import { execSync } from 'node:child_process'
import * as hub from 'agent-memory-hub'
import z from '@deepseek-ai/schemastery'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  PANEL_BASE_GLOBAL,
  describeHubState,
  resolveHubRoot,
  type AdapterConfig,
  type AgentLike,
  type HostContext,
  type ToolDefinition,
} from './host-types.js'
import { createTools, createHubContext } from './tools.js'
import { reconcileDistillSchedule, ensureRepairTasks, type ScheduleService, type ScheduleTask } from './distill-schedule.js'

/**
 * DSH thin adapter for agent-memory-hub (ADR-0001: no host glue in core —
 * the host side is this package). Registers memory_* tools on the cordis
 * tools service; initialization is async-safe: registration is synchronous,
 * tool bodies handle hub errors and return structured payloads, so a failed
 * mount never throws into the host loader.
 *
 * Also embeds the panel HTTP surface in-process (127.0.0.1:7777, ADR-0012)
 * so the DSH sidebar panel always has its audited data source — no manual
 * `memhub serve` step. Port conflicts (a user-started serve, another session)
 * are tolerated: we skip and the existing server keeps serving.
 *
 * Zero-config contract (ADR-0032): a hub that does not exist yet is created at
 * the resolved root (~/mem-hub by default) instead of silently disabling the
 * plugin. The old behaviour left the console unbound and the GUI panel showing
 * an offline screen with no way to recover from inside DSH.
 */

export const name = 'agent-memory-hub-dsh'
export const inject = ['tools', 'systemPrompt']

function resolvePanelPort(config?: AdapterConfig): number {
  const raw = config?.panelPort ?? process.env['DSH_AMH_PANEL_PORT']
  if (raw === undefined || raw === null || raw === '') return 7777
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    // eslint-disable-next-line no-console
    console.warn(`agent-memory-hub-dsh: invalid panel port ${JSON.stringify(raw)}, using 7777`)
    return 7777
  }
  return port
}

/** Live console address; the client panel reads it from the injected global. */
interface PanelTarget {
  base: string
}

/**
 * Publish the console URL into every rendered Web page, so the client half
 * never has to assume 7777 (which breaks as soon as `panelPort` is set).
 * Read fresh at emit time: a `panelPort: 0` listener learns its port later.
 */
function publishPanelBase(ctx: HostContext, target: PanelTarget): void {
  if (typeof ctx.on !== 'function') return
  ctx.effect?.(() => {
    const off = ctx.on?.('webserver/index-inject', (table) => {
      table.push({ kind: 'global', name: PANEL_BASE_GLOBAL, value: target.base })
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, `${name}-panel-base`)
}

/**
 * Is the server already listening on `port` actually this hub's console?
 * A random app squatting on 7777 would otherwise make the DSH sidebar render a
 * foreign page with no error anywhere; this read-only probe tells them apart.
 * Never throws, bounded to 800ms.
 */
async function panelServesHub(port: number, root: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) })
    if (!response.ok) return false
    const payload = (await response.json()) as { hubRoot?: unknown }
    if (typeof payload.hubRoot !== 'string') return false
    const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    return normalize(payload.hubRoot) === normalize(root)
  } catch {
    return false
  }
}

function listenWithRetry(
  ctx: HostContext,
  state: ReturnType<typeof hub.createApiState>,
  port: number,
  target: PanelTarget,
  root: string,
  attempts = 4,
): void {
  let server: ReturnType<typeof hub.startServer>
  try {
    server = hub.startServer(state, { port, host: '127.0.0.1' })
  } catch (error) {
    if (attempts > 1) {
      // The previous mount's server may still be draining keep-alive
      // connections; its teardown closes them, so retry shortly.
      setTimeout(() => listenWithRetry(ctx, state, port, target, root, attempts - 1), 1000)
      return
    }
    ctx.logger?.warn(`agent-memory-hub-dsh: panel server failed to start: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  server.once('listening', () => {
    const address = server.address()
    if (address !== null && typeof address === 'object') {
      target.base = `http://127.0.0.1:${address.port}`
    }
    ctx.logger?.info(`agent-memory-hub-dsh: panel console serving at ${target.base}/`)
  })
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      void panelServesHub(port, root).then((ours) => {
        if (ours) {
          ctx.logger?.info(`agent-memory-hub-dsh: panel port ${port} already serving this hub — reusing it`)
          return
        }
        ctx.logger?.warn(
          `agent-memory-hub-dsh: panel port ${port} is occupied by another service (not this memory hub); ` +
            'the DSH panel will not load until that port is free — stop it or set panelPort in the plugin config',
        )
      })
      return
    }
    ctx.logger?.warn(`agent-memory-hub-dsh: panel server error: ${error.message}`)
  })
  ctx.effect?.(() => () => {
    try {
      // close() alone waits for keep-alive connections to drain, which can
      // block the port for seconds; cut them so a re-mount binds immediately.
      server.closeAllConnections()
      server.close()
    } catch {
      // already closed
    }
  }, `${name}-panel`)
}

interface ConfigEditor {
  entries?(): Array<{ id?: string; name?: string }>
  edit(
    entry: unknown,
    update: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<unknown>
}

/** This distribution's package name, read from our own package.json so a
 *  renamed (scoped) install still finds its plugin row by name. The row id
 *  from our own patch (`agent-memory-hub-dsh`) stays the primary match: it is
 *  ours and stable across every distribution. */
let cachedOwnName: string | undefined
function ownPackageName(): string {
  if (cachedOwnName === undefined) {
    try {
      // CJS bundle: __dirname is dist/; the package root sits one level up.
      const parsed = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { name?: unknown }
      cachedOwnName = typeof parsed.name === 'string' ? parsed.name : ''
    } catch {
      cachedOwnName = ''
    }
  }
  return cachedOwnName || 'dsh-agent-memory-hub'
}

async function updatePluginRoot(ctx: HostContext, to: string): Promise<void> {
  const editor = ctx.get?.('configEditor') as ConfigEditor | undefined
  const entry = ctx.fiber?.entry
    ?? editor?.entries?.().find((candidate) => candidate.id === 'include:agent-memory-hub-dsh' || candidate.name === ownPackageName())
  if (entry === undefined || editor === undefined) {
    throw new Error(
      `configEditor unavailable; set the plugin's root to ${to} in DSH Settings → Plugins`,
    )
  }
  await editor.edit(entry, (current) => ({ ...current, root: to }))
}

function startPanelServer(ctx: HostContext, root: string, config?: AdapterConfig): ReturnType<typeof hub.createApiState> | null {
  const port = resolvePanelPort(config)
  const target: PanelTarget = { base: `http://127.0.0.1:${port}` }
  try {
    // One-click migration: copy + verify synchronously (the response is sent
    // before the plugin restart), then persist `root` through the config
    // editor. A config failure is logged; the old panel keeps running.
    const migrateRoot = (to: string) => {
      try {
        const editor = ctx.get?.('configEditor') as ConfigEditor | undefined
        if (editor === undefined) {
          return {
            ok: false,
            error: 'configEditor unavailable; copy manually with `memhub migrate --from 旧 --to 新` and set root in DSH Settings → Plugins',
          }
        }
        const result = hub.migrateHub(root, to)
        void updatePluginRoot(ctx, to)
          .then(() => ctx.logger?.info(`agent-memory-hub-dsh: migrated hub to ${to}; plugin root updated`))
          .catch((error: unknown) => {
            ctx.logger?.warn(
              `agent-memory-hub-dsh: hub copied to ${to} but plugin root was not saved: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        return { ok: true, root: to, result, configUpdate: 'pending' as const }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const state = hub.createApiState(root, undefined, undefined, migrateRoot)
    state.capabilities = { models: [], presets: [], scheduleDriver: 'dsh' }
    publishPanelBase(ctx, target)
    listenWithRetry(ctx, state, port, target, root)
    return state
  } catch (error) {
    ctx.logger?.warn(`agent-memory-hub-dsh: panel server failed to start: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

// ── scheduled distillation: hub config ↔ DSH schedule task ───────────────

function scheduleService(ctx: HostContext): ScheduleService | null {
  try {
    const service = ctx.get?.('schedule') as Partial<ScheduleService> | undefined
    if (service === undefined || service === null) return null
    if (typeof service.list !== 'function' || typeof service.create !== 'function' || typeof service.edit !== 'function') {
      return null
    }
    return service as ScheduleService
  } catch {
    return null
  }
}

/** Register the distilled skill text bundled at build time (skills/ source). */
function stripFrontmatter(raw: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)
  return match === null ? raw : raw.slice(match[0].length)
}

function registerDistillSkill(ctx: HostContext): void {
  const skills = (ctx.get?.('skills') ?? ctx.skills) as HostContext['skills'] | undefined
  if (skills === undefined || typeof skills.register !== 'function') {
    ctx.logger?.warn('agent-memory-hub-dsh: skills service unavailable; memory-distill skill not registered')
    return
  }
  try {
    const dispose = skills.register({
      name: 'memory-distill',
      description:
        '定时/批量把会话与事件流蒸馏成可复用的长期记忆提案（进「蒸馏审核」独立队列，人工批准后入库）。当需要执行一轮记忆萃取、补跑错过的蒸馏、或调试萃取质量时使用。不用于单条即时记录的随手提交（那用 memory_propose / memhub inbox）。',
      whenToUse: '定时调度到期（memory_distill due）、用户要求整理最近的会话、或排查萃取质量时。',
      content: stripFrontmatter(__DISTILL_SKILL__),
      source: 'plugin',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    ctx.effect?.(() => dispose, `${name}-distill-skill`)
    ctx.logger?.info('agent-memory-hub-dsh: memory-distill skill registered')
  } catch (error) {
    ctx.logger?.warn(`agent-memory-hub-dsh: cannot register memory-distill skill: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Keep exactly one DSH schedule task in sync with the hub's distill config.
 * The reserved session ids come back with the task; `agent/created` binds the
 * configured model before the first step (only possible for `new_once`).
 */
function startDistillSchedule(ctx: HostContext, root: string, config?: AdapterConfig): void {
  if (config?.distillSchedule === false) {
    ctx.logger?.info('agent-memory-hub-dsh: distillSchedule=false — external scheduler owns distillation')
    return
  }
  let reserved = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  let lastReport = ''

  const reconcile = async (explicitRoot?: string): Promise<void> => {
    if (explicitRoot !== undefined && explicitRoot !== root) return
    const service = scheduleService(ctx)
    if (service === null) {
      ctx.logger?.warn('agent-memory-hub-dsh: schedule service unavailable; distill config saved but no DSH task registered (use an external scheduler)')
      return
    }
    try {
      const cfg = hub.readDistillConfig(root)
      const result = await reconcileDistillSchedule(service, root, cfg)
      reserved = result.reserved
      const report = result.report
      const line = `${report.action} ${report.taskId ?? ''} ${report.timing ?? ''} ${report.model ?? ''} ${report.error ?? ''}`.trim()
      if (line !== lastReport) {
        lastReport = line
        if (report.action === 'error') ctx.logger?.warn(`agent-memory-hub-dsh: distill schedule ${line}`)
        else ctx.logger?.info(`agent-memory-hub-dsh: distill schedule ${line}`)
      }
      const repairs = hub.listRepairs(root, 'pending')
      if (repairs.length > 0) {
        const repairReports = await ensureRepairTasks(service, root, cfg, repairs)
        for (const repair of repairReports) {
          if (repair.action === 'created') ctx.logger?.info(`agent-memory-hub-dsh: repair task ${repair.repairId} created (${repair.taskId ?? ''})`)
          else if (repair.action === 'error') ctx.logger?.warn(`agent-memory-hub-dsh: repair task ${repair.repairId} failed: ${repair.error ?? ''}`)
        }
      }
    } catch (error) {
      ctx.logger?.warn(`agent-memory-hub-dsh: distill schedule reconcile failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Schedule may mount after this plugin; reconcile once it is ready.
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['schedule'], () => { void reconcile() })
    } else {
      void reconcile()
    }
  } catch (error) {
    ctx.logger?.warn(`agent-memory-hub-dsh: schedule injection failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Panel save and CLI edits are local config writes; the core notification
  // updates the task immediately instead of waiting for the polling tick.
  const offConfig = hub.onDistillConfigChanged((changedRoot) => {
    if (changedRoot === root) void reconcile()
  })
  const offRepair = hub.onRepairRequested((changedRoot, repair) => {
    if (changedRoot !== root) return
    const service = scheduleService(ctx)
    if (service === null) {
      ctx.logger?.warn('agent-memory-hub-dsh: repair requested but schedule service unavailable; external scheduler must pick it up')
      return
    }
    void ensureRepairTasks(service, root, hub.readDistillConfig(root), [repair]).then((reports) => {
      for (const report of reports) {
        if (report.action === 'created') ctx.logger?.info(`agent-memory-hub-dsh: repair task ${report.repairId} created (${report.taskId ?? ''})`)
        else if (report.action === 'error') ctx.logger?.warn(`agent-memory-hub-dsh: repair task ${report.repairId} failed: ${report.error ?? ''}`)
      }
    }).catch((error: unknown) => {
      ctx.logger?.warn(`agent-memory-hub-dsh: repair task creation failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  })
  // CLI `distill config --set` runs in another process, so poll the file as a
  // safety net. Five minutes is far cheaper than a stale automation task.
  const timer = setInterval(() => { void reconcile() }, 300_000)
  timer.unref?.()

  const offAgent = typeof ctx.on === 'function'
    ? ctx.on('agent/created', (payload: unknown) => {
        const agent = (payload as { agent?: AgentLike } | undefined)?.agent
        if (agent === undefined) return
        const selection = reserved.get(agent.id)
        if (selection === undefined) return
        try {
          agent.model?.select(selection)
          ctx.logger?.info(`agent-memory-hub-dsh: bound distill model ${selection.provider}/${selection.model} to ${agent.id}`)
        } catch (error) {
          ctx.logger?.warn(`agent-memory-hub-dsh: model select failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
    : () => {}

  ctx.effect?.(() => () => {
    offConfig()
    offRepair()
    offAgent()
    clearInterval(timer)
  }, `${name}-distill-schedule`)
}

// ── panel model catalog (optional Host services) ─────────────────────────

interface ModelCatalogLike {
  groups?: Array<{
    id?: string
    name?: string
    models?: Array<{
      id?: string
      name?: string
      reasoning?: { efforts?: Array<{ id?: string; name?: string }> }
    }>
  }>
}

async function loadPanelCapabilities(
  ctx: HostContext,
  state: NonNullable<ReturnType<typeof startPanelServer>>,
): Promise<void> {
  try {
    const controller = ctx.get?.('sessionController') as { modelCatalog?: () => Promise<ModelCatalogLike> } | undefined
    const catalog = controller?.modelCatalog === undefined ? undefined : await controller.modelCatalog()
    const models = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group.models ?? []) {
        if (group.id === undefined || model.id === undefined) continue
        models.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: model.id,
          modelName: model.name ?? model.id,
          reasoningEfforts: (model.reasoning?.efforts ?? []).flatMap((effort) =>
            effort.id === undefined ? [] : [{ id: effort.id, name: effort.name ?? effort.id }],
          ),
        })
      }
    }
    let presets: string[] = []
    try {
      const registry = ctx.get?.('agentPresets') as { list?: () => Promise<Array<{ id?: string; name?: string }>> } | undefined
      if (registry?.list !== undefined) {
        presets = (await registry.list()).flatMap((preset) => (preset.id === undefined ? [] : [preset.id]))
      }
    } catch {
      // presets are optional
    }
    state.capabilities = { models, presets, scheduleDriver: 'dsh' }
  } catch (error) {
    ctx.logger?.warn(`agent-memory-hub-dsh: model catalog unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Plugin settings schema (DSH Plugin Manager → settings). `root` is the one
 * explicit place to choose the memory hub; an empty value keeps the legacy
 * $MEMHUB_ROOT / cwd fallback so existing installs keep working.
 */
export const Config = z.object({
  root: z.string()
    .description('记忆根目录（绝对路径）。留空 = $MEMHUB_ROOT → cwd 向上最近的已初始化 hub → ~/mem-hub；跨机器/迁移后请填固定路径，例如 D:\\mem\\my-hub')
    .default(''),
  panelPort: z.number()
    .min(0)
    .max(65535)
    .description('审核面板端口，默认 7777；0 = 系统分配。同一台机器的多个 DSH profile 必须错开')
    .default(7777),
  toolConflict: z.union([z.const('skip'), z.const('suffix')])
    .description('与旧插件/其他插件工具重名时：skip 保留现有工具，suffix 注册为 memory_*__amh')
    .default('skip'),
  autoInit: z.boolean()
    .description('root 不存在时自动创建 hub（默认 true）；关闭后必须先用 memhub init 初始化')
    .default(true),
  distillSchedule: z.boolean()
    .description('把定时蒸馏配置同步为 DSH schedule 任务；关闭时由外部调度器运行 memhub distill due')
    .default(true),
})

/**
 * Resolve the hub root, creating it when absent. Returns undefined only when
 * the operator opted out (`autoInit: false`) or creation failed — the one case
 * where staying disabled is the honest answer.
 */
function ensureHub(ctx: HostContext, config?: AdapterConfig): string | undefined {
  const root = resolveHubRoot(config)
  if (!isAbsolute(root)) {
    ctx.logger?.warn(
      `agent-memory-hub-dsh: hub root must be an absolute path (got ${JSON.stringify(root)}); set root in DSH Settings → Plugins`,
    )
    return undefined
  }
  if (hub.isHubInitialized(root)) {
    ctx.logger?.info(`agent-memory-hub-dsh: using ${describeHubState(root)}`)
    return root
  }
  if (config?.autoInit === false) {
    ctx.logger?.warn(
      `agent-memory-hub-dsh: ${describeHubState(root)} — autoInit is off, so memory tools and the console stay disabled (run \`memhub init --root ${root}\`)`,
    )
    return undefined
  }
  try {
    const created = hub.initHub(root)
    ctx.logger?.info(
      `agent-memory-hub-dsh: ${describeHubState(root)} is now initialized${created.created.length > 0 ? ` (created ${created.created.join(', ')})` : ''}`,
    )
    return root
  } catch (error) {
    ctx.logger?.warn(
      `agent-memory-hub-dsh: cannot initialize hub at ${root}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

export function apply(ctx: HostContext, config?: AdapterConfig): void {
  const root = ensureHub(ctx, config)
  if (root === undefined) return
  const panelState = startPanelServer(ctx, root, config)
  if (panelState !== null) {
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['sessionController'], () => { void loadPanelCapabilities(ctx, panelState) })
      } catch {
        // optional service; the panel falls back to free-text model input
      }
    } else {
      void loadPanelCapabilities(ctx, panelState)
    }
  }
  registerDistillSkill(ctx)
  startDistillSchedule(ctx, root, config)
  const hubCtx = createHubContext(config, root)
  const conflict = config?.toolConflict ?? 'skip'
  const disposers: Array<() => void> = []
  for (const definition of createTools(hubCtx)) {
    const { run, ...rest } = definition
    let toolName = rest.name
    // DSH 0.2.3-alpha renamed the tool-executor rows to tool *registries* and
    // made `ctx.tools.get()` throw `TOOL_REGISTRY_UNAVAILABLE` until a root is
    // selected. A plugin applied before that root exists must not abort: an
    // unavailable lookup only means "conflict state unknown", so register
    // optimistically and let the (later) root receive the contribution.
    let existing: ToolDefinition | undefined
    try {
      existing = ctx.tools.get(toolName)
    } catch {
      existing = undefined
    }
    if (existing !== undefined) {
      if (conflict === 'skip') {
        ctx.logger?.warn(
          `agent-memory-hub-dsh: tool ${toolName} already registered by host or another plugin; skipping (toolConflict: skip)`,
        )
        continue
      }
      toolName = `${toolName}__amh`
      ctx.logger?.warn(`agent-memory-hub-dsh: tool name collision — registered as ${toolName} (toolConflict: suffix)`)
    }
    const tool: ToolDefinition = {
      ...rest,
      name: toolName,
      execute: (args) => run(args),
    }
    try {
      disposers.push(ctx.tools.register(tool))
    } catch (error) {
      ctx.logger?.warn(
        `agent-memory-hub-dsh: cannot register ${toolName}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  ctx.logger?.info(`agent-memory-hub-dsh: ${disposers.length} memory tools registered (hub: ${root})`)

  // ── Session lifecycle hooks (restores the predecessor's capability) ──
  // 老版本记忆管理（dsh-memory-evolve 时代）有两个主动钩子，v0.1.2x 的纯
  // 工具化重构把它们丢了，这里恢复：
  //  1) 会话开始前查询：systemPrompt 尾消息注入本轮记忆快照（L0 hits +
  //     行为引导），DSH 只在文本变化时重新附加，缓存友好；
  //  2) 结束后提交：同一注入内带结束引导——模型在收尾时调 memory_close_task
  //     / memory_propose 写回（老版本同款机制：引导语驱动，不做后台魔法写）。
  if (ctx.systemPrompt !== undefined) {
    let lastText = ''
    let lastAt = 0
    const disposersSystem = () => {
      try {
        const dispose = ctx.systemPrompt?.context({
          name: 'agent-memory-hub:snapshot',
          order: 90,
          text: (context) => {
            // Throttle: BM25 over a large hub is cheap but not free, and
            // this runs on every render; 30s TTL keeps it negligible.
            const now = Date.now()
            if (now - lastAt < 30_000 && lastText !== '') return lastText
            lastAt = now
            const cwd = context.agent?.session?.header?.cwd
            const intent = cwd !== undefined ? `项目上下文 ${cwd.split(/[\\/]/).pop() ?? cwd}` : '当前工作上下文'
            try {
              // Federation liveness line (restores "可见的远端变化感知"):
              // local entry count + ahead/behind vs the central remote.
              let liveness = ''
              try {
                const total = hub.listEntries(hubCtx.root).length
                const st = execSync(`git -C ${JSON.stringify(hubCtx.root)} status -sb`, { timeout: 3000 }).toString().split('\n')[0] ?? ''
                const ahead = /ahead (\d+)/.exec(st)?.[1]
                const behind = /behind (\d+)/.exec(st)?.[1]
                const state = ahead !== undefined || behind !== undefined
                  ? `领先 ${ahead ?? 0} / 落后 ${behind ?? 0}（memhub sync push/pull 同步）`
                  : '与中心一致'
                liveness = `本地 ${total} 条（含私有）· 与中心：${state}\n`
              } catch {
                // not a git hub or git missing — skip the line silently
              }
              // Approval reminder (S2 gap from the S1 pilot): pending proposals
              // need a human — surface the count every session start so the
              // model actively tells the user when review is owed.
              let pendingLine = ''
              try {
                const pendingCount = hub.listProposals(hubCtx.root).length
                if (pendingCount > 0) pendingLine = `待审批 ${pendingCount} 条提案（memhub inbox list 查看；面板 127.0.0.1:7777 也可审）\n`
              } catch {
                // hub read failed — keep the snapshot going without the line
              }
              const pack = hub.preflight(hubCtx.index, hubCtx.root, hubCtx.workspace.workspaceId, intent, {
                teamId: process.env['MEMHUB_TEAM'],
              })
              const hits = pack.hits ?? []
              const lines = hits.map((hit: { id: string; title: string; abstract?: string }) => `- ${hit.id} ${hit.title}${hit.abstract ? `：${hit.abstract}` : ''}`)
              lastText = `${liveness}${pendingLine}` + (lines.length === 0
                ? '（记忆中枢：本意图暂无命中。会话收尾时若有可沉淀知识，用 memory_propose 提交、memory_close_task 关闭任务——有实质 note 的 close 会自动生成待审提案。）'
                : `【记忆中枢快照 · 意图：${intent}】开始工作前可参考：\n${lines.join('\n')}\n（详情用 memory_get；标 key: true 的条目会永远伴随注入。会话收尾时用 memory_propose 提交新知识、memory_close_task 关闭任务——有实质 note 的 close 自动生成待审提案。）`)
            } catch (error) {
              lastText = ''
              ctx.logger?.warn(`agent-memory-hub-dsh: preflight snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            return lastText
          },
        })
        if (typeof dispose === 'function') {
          ctx.effect?.(() => dispose, `${name}-snapshot`)
        }
        ctx.logger?.info('agent-memory-hub-dsh: session snapshot hook registered (start-query + end-commit guidance)')
      } catch (error) {
        ctx.logger?.warn(`agent-memory-hub-dsh: systemPrompt hook unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    disposersSystem()
  }
  ctx.effect?.(() => () => {
    for (const dispose of disposers) dispose()
  }, name)
  if (process.env['DSH_AMH_DEBUG'] === '1') {
    // Compatibility diagnostics for host-API shifts (e.g. 0.2.3-alpha's tool
    // registry roots). Off by default; set DSH_AMH_DEBUG=1 before boot.
    console.warn(
      `[amh-debug] tools=${disposers.length} panel=${panelState !== null} ` +
        `systemPrompt.context=${typeof ctx.systemPrompt?.context === 'function'}`,
    )
  }
}
