import * as hub from 'agent-memory-hub'
import { renderJson, resolveHubRoot, type AdapterConfig, type HostContext, type ToolDefinition } from './host-types.js'

/**
 * Tool shells: one behavior, one implementation. Every tool is a thin forward
 * to agent-memory-hub core. There is deliberately NO memory_commit tool here:
 * commits enter knowledge/ only through the human channels (`memhub inbox`
 * / the serve panel) — the fail-closed gate stays closed inside the host.
 *
 * Host contract (dsh 0.2.x): every tool must declare
 * `output { schema, render }` and expose `isConcurrencySafe()` as a method.
 */

interface HubContext {
  root: string
  workspace: hub.ResolvedWorkspace
  index: hub.SearchIndex
  metrics: hub.SearchMetrics
}

export function createHubContext(config?: AdapterConfig, rootOverride?: string): HubContext {
  // apply() resolves (and, when needed, creates) the hub once; reuse that exact
  // root so tool calls and the console can never disagree about the directory.
  const root = rootOverride ?? resolveHubRoot(config)
  const workspace = hub.resolveWorkspace(process.cwd())
  const index = hub.preflightIndex(root)
  return { root, workspace, index, metrics: hub.emptyMetrics(index) }
}

function refreshIndex(ctx: HubContext): void {
  ctx.index = hub.preflightIndex(ctx.root)
  ctx.metrics = hub.emptyMetrics(ctx.index)
}

function errorPayload(error: unknown): { error: string; code?: string } {
  if (error instanceof hub.HubError) return { error: error.message, code: error.code }
  return { error: error instanceof Error ? error.message : String(error) }
}

/** Host output contract is lossless JSON: strip explicit `undefined` values
 * from every tool result at the boundary — legacy hub data can carry optional
 * keys in any shape, so the adapter normalizes rather than trusting each path. */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item)) as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) out[key] = stripUndefined(item)
    }
    return out as T
  }
  return value
}

async function safe(tool: ToolDefinition, args: Record<string, unknown>): Promise<unknown> {
  try {
    return stripUndefined(await tool.execute(args, undefined))
  } catch (error) {
    return errorPayload(error)
  }
}

export function createTools(ctx: HubContext): Array<ToolDefinition & { run: (args: Record<string, unknown>) => Promise<unknown> }> {
  const definitions: Array<ToolDefinition & { run: (args: Record<string, unknown>) => Promise<unknown> }> = []

  const define = (tool: Omit<ToolDefinition, 'execute' | 'output' | 'isConcurrencySafe'> & {
    execute: ToolDefinition['execute']
    concurrencySafe?: boolean
  }) => {
    definitions.push({
      ...tool,
      output: { schema: {}, render: renderJson },
      ...(tool.concurrencySafe === true ? { isConcurrencySafe: () => true } : {}),
      run: (args: Record<string, unknown>) => safe({ ...tool, execute: tool.execute } as ToolDefinition, args),
    } as ToolDefinition & { run: (args: Record<string, unknown>) => Promise<unknown> })
  }

  define({
    name: 'memory_search',
    description:
      "Search the user's accepted long-term memory (workspace + global, plus the team/domain layer when team is given). Use it before planning or modifying a project, and after a preflight hint points at an entry. Returns ranked hits with summaries; call memory_get for the body and memory_cite after actually using an entry. Also accepts an exact knowledge-id locator as the query, e.g. \"API-000001\" or \"API-000001@v2\" (case-insensitive), which resolves straight to that entry.",
    concurrencySafe: true,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords, a natural-language question, or an exact id locator like "API-000001" / "API-000001@v2".',
        },
        team: { type: 'string', description: 'Team/domain id — without it, team-layer knowledge is invisible to search.' },
        detail: { type: 'string', enum: ['L0', 'L1', 'L2'], description: 'L0 abstract only; L1 adds summary; L2 adds body.' },
        limit: { type: 'number' },
        types: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
    execute: (args) => {
      const hits = hub.searchWithMetrics(ctx.index, ctx.metrics, String(args['query']), {
        workspaceId: ctx.workspace.workspaceId,
        teamId: (args['team'] as string | undefined) ?? process.env['MEMHUB_TEAM'],
        detail: (args['detail'] as hub.DetailLevel | undefined) ?? 'L1',
        limit: typeof args['limit'] === 'number' ? args['limit'] : undefined,
        types: args['types'] as string[] | undefined,
      })
      return {
        hits: hits.map((hit) => ({
          id: hit.id,
          version: hit.version,
          type: hit.type,
          title: hit.title,
          abstract: hit.abstract,
          ...(hit.summary !== undefined ? { summary: hit.summary } : {}),
          score: hit.score,
        })),
        workspace: ctx.workspace.workspaceId,
        exact: ctx.workspace.exact,
      }
    },
  })

  define({
    name: 'memory_get',
    description:
      'Read one knowledge entry by ID. Returns metadata + summary by default; pass full=true only when the whole body is needed.',
    concurrencySafe: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        full: { type: 'boolean' },
      },
      required: ['id'],
    },
    execute: (args) => {
      const entry = hub.getEntry(ctx.root, String(args['id']))
      // Host output contract is lossless JSON: never emit explicit `undefined`
      // property values — omit the key instead.
      return {
        frontmatter: entry.frontmatter,
        ...(args['full'] === true ? { body: entry.body } : {}),
        path: entry.path,
      }
    },
  })

  define({
    name: 'memory_status',
    description:
      'Read-only self check: hub root, workspace identity (exact=false means synthetic fallback), writer lock holder, metrics, counts.',
    concurrencySafe: true,
    parameters: { type: 'object', properties: {} },
    execute: () => ({
      hubRoot: ctx.root,
      initialized: hub.isHubInitialized(ctx.root),
      workspace: ctx.workspace,
      lock: hub.lockInfo(ctx.root),
      metrics: ctx.metrics,
      acceptedCount: hub.listEntries(ctx.root).length,
      pendingCount: hub.listProposals(ctx.root).length,
    }),
  })

  define({
    name: 'memory_preflight',
    description:
      'Build the L0 static pack for this turn: top-3 hits, one line each, with a token estimate. Records a preflight.recorded event. Inject the pack only when status=ready.',
    concurrencySafe: true,
    parameters: {
      type: 'object',
      properties: {
        intent: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['intent'],
    },
    execute: (args) =>
      hub.preflight(ctx.index, ctx.root, ctx.workspace.workspaceId, String(args['intent']), {
        limit: typeof args['limit'] === 'number' ? args['limit'] : undefined,
      }),
  })

  define({
    name: 'memory_propose',
    description:
      'Create a pending candidate (pending/PRO-*.md). This NEVER writes knowledge/ directly — a human must approve via the serve panel or `memhub inbox`. Always include sourceRefs evidence. Write the title as a standalone conclusion (not "任务回写：…" or "完成了…" process narration); near-identical submissions are deduped — if the result contains duplicate, do NOT submit again: reuse duplicate.existingId (a pending twin absorbed the new evidence; an accepted twin was auto-superseded). To RE-EXTRACT an existing entry (e.g. generalize an environment-specific flow into a universal one), pass supersedes: [entryId] — approval then bumps that entry\'s version instead of creating a duplicate. Pass team=<teamId> to propose into that team/domain layer (still human-approved before it lands). Pass department: true for the department/global layer. Pass private: true to write straight into the personal tier (knowledge-private/ — never leaves the hub, no team approval).',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['decision', 'constraint', 'knowledge', 'api-catalog', 'process', 'open-questions', 'runtime-base', 'playbooks', 'assets'] },
        title: { type: 'string' },
        summary: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        sourceRefs: { type: 'array', items: { type: 'string' } },
        layer: { type: 'string', enum: ['L1', 'L2', 'L3'], description: 'Memory maturity: L1 atomic (default), L2 scenario, L3 core. L0 raw conversation is never written to the hub.' },
        team: { type: 'string', description: 'Team/domain id to propose into (else the current project workspace layer).' },
        department: { type: 'boolean', description: 'true = propose into the department/global layer (human approval still required).' },
        private: { type: 'boolean', description: 'true = write straight into the personal private tier (knowledge-private/, never leaves the hub, no team approval).' },
        supersedes: { type: 'array', items: { type: 'string' }, description: 'Entry id(s) this proposal re-extracts; approval upgrades their version.' },
        distilledFrom: {
          type: 'array',
          items: { type: 'string' },
          description: 'Accepted entry ids this proposal distills. On approval the new entry records derived_from and these sources are soft-retired (deprecated) with a ledger link so the batch can be rolled back.',
        },
        origin: { type: 'string', description: 'Provenance tag. Use "distill" for scheduled-distillation output so the proposal lands in the separate 蒸馏审核 queue instead of the instant inbox.' },
        originId: { type: 'string', description: 'Origin batch id (the RUN-xxxx id from `memhub distill run start`). Required alongside origin="distill" so the whole batch groups for review and rollback.' },
      },
      required: ['type', 'title', 'summary', 'body'],
    },
    execute: (args) => {
      const acquired = hub.acquireLock(ctx.root)
      if (!acquired.ok) return { error: 'another writer holds the lease', code: hub.ErrorCode.E_READONLY }
      const token = acquired.lock?.token ?? ''
      try {
        hub.assertFencing(ctx.root, token)
        const supersedes = args['supersedes'] as string[] | undefined
        const distilledFrom = Array.isArray(args['distilledFrom']) ? (args['distilledFrom'] as unknown[]).map(String) : undefined
        const team = (args['team'] as string | undefined) ?? process.env['MEMHUB_TEAM']
        const department = args['department'] === true
        const layerRaw = args['layer']
        if (layerRaw !== undefined && !hub.isMemoryLayer(layerRaw)) throw new Error('layer must be L1, L2 or L3')
        const layerExtra = layerRaw !== undefined ? { extra: { layer: layerRaw, layer_role: hub.roleForLayer(layerRaw) } } : {}
        if (args['private'] === true) {
          // ADR-0023 personal tier: direct write, no team approval, never leaves.
          const committed = hub.commitKnowledge(
            ctx.root,
            {
              type: args['type'] as hub.KnowledgeType,
              title: String(args['title']),
              summary: String(args['summary']),
              scope: { level: 'private' },
              tags: args['tags'] as string[] | undefined,
              body: String(args['body']),
              sourceRefs: (args['sourceRefs'] as string[] | undefined) ?? [],
              ...layerExtra,
              actor: 'model',
            },
            {
              readSequences: hub.readSequences,
              writeSequences: hub.writeSequences,
              appendLedger: (root, record) => hub.appendLedger(hub.ledgerPath(root), record),
            },
          )
          return { knowledgeId: committed.id, path: committed.path, scope: 'private', note: '已直写个人私有层（knowledge-private/，永不外流，无需团队审批）' }
        }
        const proposal = hub.createProposal(
          ctx.root,
          {
            type: args['type'] as hub.KnowledgeType,
            title: String(args['title']),
            summary: String(args['summary']),
            scope: department ? { level: 'global' } : team !== undefined && team !== '' ? { level: 'domain', domainId: team } : { level: 'project', workspaceId: ctx.workspace.workspaceId },
            tags: args['tags'] as string[] | undefined,
            body: String(args['body']),
            sourceRefs: (args['sourceRefs'] as string[] | undefined) ?? [],
            ...layerExtra,
            ...(supersedes !== undefined && supersedes.length > 0 ? { supersedes } : {}),
            ...(distilledFrom !== undefined && distilledFrom.length > 0 ? { distilledFrom } : {}),
            // ADR-0031: keep scheduled-distillation output out of the instant
            // inbox — the two review queues have different contexts.
            ...(typeof args['origin'] === 'string' && args['origin'] !== '' ? { origin: args['origin'] } : {}),
            ...(typeof args['originId'] === 'string' && args['originId'] !== '' ? { originId: args['originId'] } : {}),
            actor: 'model',
          },
          {
            readSequences: hub.readSequences,
            writeSequences: hub.writeSequences,
            appendLedger: (root, record) => hub.appendLedger(hub.ledgerPath(root), record),
          },
        )
        return {
          proposalId: proposal.id,
          path: proposal.path,
          scope: department ? 'department' : team !== undefined && team !== '' ? `team:${team}` : 'project:current-workspace',
          pendingCount: hub.listProposals(ctx.root).length,
          ...(proposal.duplicate !== undefined ? { duplicate: proposal.duplicate } : {}),
          ...(proposal.autoSupersedes !== undefined ? { autoSupersedes: proposal.autoSupersedes } : {}),
          nextStep: proposal.duplicate?.kind === 'pending'
            ? 'duplicate: reuse the existing proposal (new evidence was merged); do not submit it again'
            : 'human approval via panel or `memhub inbox approve`',
        }
      } finally {
        hub.releaseLock(ctx.root, token)
      }
    },
  })

  define({
    name: 'memory_cite',
    description:
      'Record that a knowledge entry influenced the current task (audit + aging signal). Cite after actually using an entry — search hits are not citations.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        purpose: { type: 'string' },
      },
      required: ['id', 'purpose'],
    },
    execute: (args) => {
      const id = String(args['id'])
      hub.getEntry(ctx.root, id) // must exist
      hub.appendLedger(hub.ledgerPath(ctx.root), {
        type: 'citation.added',
        id,
        purpose: String(args['purpose']),
        at: new Date().toISOString(),
      })
      return { cited: id }
    },
  })

  define({
    name: 'memory_close_task',
    description:
      'Close the current task with a writeback assessment (proposed / no_new_knowledge / needs_evidence / deferred). Bookkeeping only.',
    parameters: {
      type: 'object',
      properties: {
        assessment: { type: 'string', enum: ['proposed', 'no_new_knowledge', 'needs_evidence', 'deferred'] },
        note: { type: 'string' },
      },
      required: ['assessment'],
    },
    execute: (args) => {
      hub.appendLedger(hub.ledgerPath(ctx.root), {
        type: 'task.closed',
        assessment: args['assessment'],
        note: typeof args['note'] === 'string' ? args['note'] : undefined,
        at: new Date().toISOString(),
      })
      // 记忆及时生成（restores the predecessor's auto-capture): a substantive
      // closing note becomes a PENDING proposal for panel review — the model
      // no longer has to remember to call memory_propose separately.
      const note = typeof args['note'] === 'string' ? args['note'] : ''
      if (args['assessment'] === 'proposed' && note.trim().length >= 50) {
        try {
          const helpers = {
            readSequences: hub.readSequences,
            writeSequences: hub.writeSequences,
            appendLedger: (r: string, rec: unknown) => hub.appendLedger(`${r}/records/ledger.jsonl`.replace('//records', '/records'), rec as never),
          }
          // A conclusion-style title, not "任务回写：<note>" — the latter is
          // exactly the process narration the distill quality gate rejects.
          const clean = note.trim()
          const firstClause = clean.split(/[。！？\n]/)[0]?.trim() ?? clean
          const title = (firstClause.length >= 12 ? firstClause : `会话记忆：${clean.slice(0, 40)}`).slice(0, 80)
          const proposal = hub.createProposal(ctx.root, {
            type: 'knowledge',
            title,
            summary: clean.slice(0, 200),
            scope: { level: 'project', workspaceId: ctx.workspace.workspaceId },
            tags: ['session-writeback'],
            body: note,
            actor: process.env['MEMHUB_USER'] ?? 'session-close',
            sourceRefs: [`note: ${clean.slice(0, 200)}`, 'task.closed'],
          }, helpers)
          const pendingCount = hub.listProposals(ctx.root).length
          return { closed: true, proposal: proposal.id, pendingCount, hint: `面板 inbox 审批后入库；另有 ${pendingCount - 1} 条待审` }
        } catch {
          // duplicate title / validation — the note is still recorded above
        }
      }
      // Approval reminder: surface the waiting count so the model tells the user.
      const pendingCount = hub.listProposals(ctx.root).length
      return { closed: true, pendingCount, ...(pendingCount > 0 ? { hint: `还有 ${pendingCount} 条提案待人工审批（memhub inbox list 查看）` } : {}) }
    },
  })

  define({
    name: 'memory_dejavu',
    description:
      'Day-zero deja-vu check: has a similar conversation already happened? Index a transcript (action=index; tokens + preview only — the body stays with the host) or query overlaps (action=check).',
    concurrencySafe: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['index', 'check'] },
        sessionId: { type: 'string' },
        text: { type: 'string' },
        location: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['action'],
    },
    execute: (args) => {
      const action = String(args['action'])
      if (action === 'index') {
        const sessionId = args['sessionId'] as string | undefined
        const text = String(args['text'] ?? '')
        const location = String(args['location'] ?? '')
        if (sessionId === undefined || text === '' || location === '') {
          throw new hub.HubError(hub.ErrorCode.E_VALIDATION, 'dejavu index requires sessionId, text and location')
        }
        return hub.indexTranscript(ctx.root, { sessionId, text, location })
      }
      return {
        sessions: hub.readTranscriptIndex(ctx.root).length,
        dejaVu: hub.detectDejaVu(ctx.root, String(args['query'] ?? '')),
      }
    },
  })

  define({
    name: 'memory_distill',
    description:
      'Scheduled distillation (ADR-0031) without a shell. Actions: status (config + next trigger + due + last run + queue depth), due, start (open a RUN-xxxx batch), material (ledger events + entry index since the watermark), curate (duplicate/merge/aging analysis with the configured thresholds), finish (staged + advances the extraction watermark), fail, queue, config. The hub never calls a model: you distill, and every proposal still needs human approval in the 蒸馏审核 tab.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'due', 'start', 'material', 'curate', 'finish', 'fail', 'queue', 'config'] },
        runId: { type: 'string', description: 'Batch identity for start/finish/fail (RUN-xxxx).' },
        repairId: { type: 'string', description: 'Repair request id (REP-xxxx) to address in this run (start only).' },
        trigger: { type: 'string', description: 'schedule | manual | catchup (start only).' },
        model: { type: 'string', description: 'Model label recorded on the run (start only).' },
        since: { type: 'string', description: 'Override the material window start (ISO; material only).' },
        counts: { type: 'object', description: 'finish counts: candidates/proposed/approved/rejected/deferred/autoPromoted.' },
        error: { type: 'string', description: 'Failure reason (fail only).' },
      },
      required: ['action'],
    },
    concurrencySafe: false,
    execute: (args) => hub.runDistillAction(ctx.root, args),
  })

  return definitions
}

export { refreshIndex, resolveHubRoot, type HostContext }
