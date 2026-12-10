#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { ErrorCode, HubError } from './core/errors.js'
import { atomicWrite } from './core/atomic.js'
import { initHub, isHubInitialized, LEDGER_FILE, readHubConfig } from './core/hub.js'
import { migrateHub } from './core/migrate.js'
import { federationStatus } from './core/federation.js'
import { pushBackupGit } from './core/federation-runner.js'
import { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from './core/ledger.js'
import { acquireLock, assertFencing, lockInfo, releaseLock } from './core/lock.js'
import { registerWorkspace, resolveWorkspace } from './core/registry.js'
import { buildIndex, emptyMetrics, search } from './core/search.js'
import { commitKnowledge, commitProposal, createProposal, deferProposal, getEntry, isProposalDeferred, listEntries, listProposals, reopenProposal, repairReferencesFromLedger } from './core/store.js'
import { splitFrontmatter } from './core/frontmatter.js'
import { analyzeCurate } from './core/curate.js'
import { validateHub } from './core/validate.js'
import { requireApproval } from './core/approval.js'
import { createApiState } from './transport/server.js'
import { autoCommit } from './transport/autocommit.js'
import { startServer, serverUrl } from './transport/http.js'
import { createState, handleRpc, serveStdio, TOOLS, type TransportState } from './transport/mcp.js'
import { gradeFor } from './transport/server.js'
import { hasTencentKey, readTencentConfig, saveTencentConfig, setTencentKey } from './core/tencent-config.js'
import { tencentLog, tencentPull, tencentPush, tencentStatus, type TencentPushOptions } from './core/tencent-sync.js'
import { buildExtractionMaterial, countLedgerEventsSince, readExtractState, writeExtractState } from './core/extract.js'
import {
  DISTILL_PROMPT_VERSION,
  closeReviewedRuns,
  computeDistillStatus,
  emptyRunCounts,
  failRunRecord,
  finishRunRecord,
  listRuns,
  listRepairs,
  pendingDistillByRun,
  portableDistillPrompt,
  readDistillConfig,
  readRun,
  requestRepair,
  rollbackDistill,
  startRunRecord,
  writeDistillConfig,
  writeRun,
  type DistillRun,
} from './core/distill.js'

/**
 * memhub CLI — same core, same behavior as the MCP tools (one behavior, one
 * implementation). Subcommands: init / mcp / search / get / status / propose /
 * inbox (list|approve|reject).
 */

interface CliArgs {
  _: string[]
  root: string
  workspace?: string
  json?: boolean
  limit?: number
  detail?: 'L0' | 'L1' | 'L2'
  full?: boolean
  channel?: string
  note?: string
  override?: boolean
  port?: number
  open?: boolean
  remote?: string
  message?: string
  since?: string
  branch?: string
  home?: string
  setEnv?: boolean
  host?: string
  token?: string
  team?: string
  /** propose: write to the department (global) layer */
  department?: boolean
  teamRepo?: string
  deptRepo?: string
  domainTokens?: string
  /** distill: run identity (`--run-id`) and structured payloads. */
  runId?: string
  trigger?: string
  meta?: string
  counts?: string
  error?: string
  /** distill config: inline JSON patch */
  set?: string
  /** propose: JSON file with one proposal or an array of them */
  input?: string
  /** approve: keep distilled sources accepted (default: retire them) */
  retireSources?: boolean
  /** distill rollback: derived entry id + optionally deprecate it */
  derived?: string
  deprecateDerived?: boolean
  /** inbox: show only deferred proposals / defer until */
  deferred?: boolean
  until?: string
  /** repair: what was wrong, and which repair request to start */
  feedback?: string
  repairId?: string
  rejectPending?: boolean
  rollbackApproved?: boolean
  /** migrate: source/destination and whether to remove the source after verify */
  from?: string
  to?: string
  move?: boolean
}

/** Recursive directory collector (titleCache mtime bump after pull). */
function* walkDirsHub(base: string): Generator<string> {
  if (!existsSync(base)) return
  for (const e of readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const p = join(base, e.name)
    yield p
    yield* walkDirsHub(p)
  }
}

/** ADR-0024 personal tier: every user gets ONE private cloud repo. It carries
 * ONLY `knowledge-private/` — shared team/department knowledge already travels
 * through the central git repo; mirroring `knowledge/` here duplicated it and
 * made a fresh machine's local shared history unrelated to the personal repo. */
/** Make sure the main `knowledge/` repo never commits personalCommand's own
 * `.git-personal` directory. Older hubs predate the template line; `personal
 * init/sync` upgrades them in place before any git add. */
function ensurePersonalIgnored(root: string): void {
  const path = join(root, '.gitignore')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (!/^\.git-personal\/$/m.test(text)) {
    atomicWrite(path, `${text.trimEnd()}${text.trimEnd() === '' ? '' : '\n'}.git-personal/\n`)
  }
  // Upgrade a hub that already tracked the internal personal git dir before
  // the ignore line existed: untrack it (the objects remain recoverable from
  // git history, but future shared commits stay clean).
  if (git(root, ['ls-files', '.git-personal']).ok) {
    git(root, ['rm', '-r', '--cached', '.git-personal'])
  }
}

/** The personal mirror carries private memory only; shared knowledge follows
 * the central repo. Rewritten on every personal init/sync so an older mirror
 * that included knowledge/ stops adding it. */
function ensurePersonalExcludes(root: string): void {
  const personalDir = join(root, '.git-personal')
  if (!existsSync(personalDir)) return
  mkdirSync(join(personalDir, 'info'), { recursive: true })
  writeFileSync(join(personalDir, 'info', 'exclude'), ['knowledge/', 'records/', 'index/', 'pending/', 'history/', 'journal/', 'hub.yaml', 'MEMORY-HUB.md', '.git', '.git-personal', '.gitignore', '.DS_Store', 'Thumbs.db', ''].join('\n'))
}

export function personalCommand(root: string, sub: string, remote?: string): { ok: boolean; [key: string]: unknown } {
  const personalDir = join(root, '.git-personal')
  const gd = ['--git-dir', personalDir, '--work-tree', root]
  ensurePersonalIgnored(root)
  if (sub === 'init') {
    if (remote === undefined || remote === '') return { ok: false, error: 'usage: memhub personal init --remote git@github.com:<you>/memory-hub-<user>.git' }
    if (!existsSync(personalDir)) {
      const init = git(root, [...gd, 'init', '-b', 'personal'])
      if (!init.ok) return { ok: false, error: init.output }
    }
    ensurePersonalExcludes(root)
    const hasRemote = git(root, [...gd, 'remote', 'get-url', 'personal'])
    if (!hasRemote.ok) git(root, [...gd, 'remote', 'add', 'personal', remote])
    // CI runners / fresh machines have no global git identity — the personal
    // mirror must still be able to commit. Set a repo-local neutral identity
    // ONLY when none exists (a real configured identity is never clobbered).
    if (!git(root, [...gd, 'config', 'user.email']).ok) git(root, [...gd, 'config', 'user.email', 'memhub-personal@local'])
    if (!git(root, [...gd, 'config', 'user.name']).ok) git(root, [...gd, 'config', 'user.name', 'memhub-personal'])
    const configPath = join(root, 'hub.yaml')
    const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8').replace(/personal-remote:.*\n?/g, '').trimEnd() + '\n' : ''
    atomicWrite(configPath, `${existing}personal-remote: ${remote}\n`)
    return { ok: true, note: `个人私有仓已绑定（独立 git dir，knowledge-private 会同步）:${remote}` }
  }
  if (sub === 'sync') {
    if (!existsSync(personalDir)) return { ok: false, error: 'not configured — run: memhub personal init --remote <url>' }
    ensurePersonalExcludes(root)
    // F02: two machines alternating `personal sync` must converge on ONE
    // dataset WITHOUT silent overwrites. Merge semantics, never
    // checkout-overwrite:
    //   1) commit any local changes first (clean base for the merge);
    //   2) fetch the personal branch;
    //   3) merge it in — both sides' entries survive; a real conflict on the
    //      same file ABORTS loudly (stage: 'merge'), never continues to push;
    //   4) commit + push.
    const addLocal = git(root, [...gd, 'add', '-A'])
    if (addLocal.ok && existsSync(join(root, 'knowledge-private'))) git(root, [...gd, 'add', '-f', 'knowledge-private'])
    if (addLocal.ok) git(root, [...gd, 'commit', '-m', `local snapshot ${new Date().toISOString()}`])
    const url = git(root, [...gd, 'remote', 'get-url', 'personal'])
    if (url.ok) {
      const fetched = git(root, [...gd, 'fetch', 'personal', 'personal'])
      if (fetched.ok) {
        const localHead = git(root, [...gd, 'rev-parse', 'HEAD']).ok
        const remoteHead = git(root, [...gd, 'rev-parse', 'personal/personal']).ok
        if (remoteHead && !localHead) {
          // Fresh local, remote already has history: adopt it whole.
          const adopt = git(root, [...gd, 'reset', '--hard', 'personal/personal'])
          if (!adopt.ok) return { ok: false, stage: 'merge', error: adopt.output }
        } else if (remoteHead && localHead) {
          const merge = git(root, [...gd, 'merge', 'personal/personal', '--no-edit'])
          if (!merge.ok) return { ok: false, stage: 'merge', error: merge.output, hint: '同一私有条目的两机修改需人工合并：解决后 git -C <hub> --git-dir=.git-personal --work-tree=<hub> add -A 并 commit，再重跑 memhub personal sync' }
        }
        // else: empty remote or nothing new — nothing to integrate
      } else if (!fetched.output.includes("couldn't find remote ref")) {
        return { ok: false, stage: 'fetch', error: fetched.output }
      }
    }
    const add = git(root, [...gd, 'add', '-A'])
    if (!add.ok) return { ok: false, stage: 'add', error: add.output }
    // The work-tree .gitignore (correctly) hides knowledge-private from the
    // CENTRAL remote — but this is the PERSONAL mirror, where private MUST
    // travel. Force-add it on top of the normal add.
    if (existsSync(join(root, 'knowledge-private'))) git(root, [...gd, 'add', '-f', 'knowledge-private'])
    const commit = git(root, [...gd, 'commit', '-m', `personal snapshot ${new Date().toISOString()}`])
    // A brand-new account with no private entries has no commit to push.
    if (!git(root, [...gd, 'rev-parse', 'HEAD']).ok) {
      return { ok: true, committed: 'nothing new', pushed: 'nothing', note: 'personal mirror is empty (no private entries yet)' }
    }
    const push = git(root, [...gd, 'push', '-u', 'personal', 'personal'])
    if (push.ok) {
      // Bump dir mtimes so the titleCache (dir-mtime stamp) sees the
      // pulled private entries in THIS process and every other process.
      const now = new Date()
      try {
        const privDir = join(root, 'knowledge-private')
        if (existsSync(privDir)) utimesSync(privDir, now, now)
      } catch {
        // vanished mid-sync: harmless
      }
    }
    return { ok: push.ok, committed: commit.ok ? 'yes' : 'nothing new', pushed: push.ok ? 'yes' : 'no', output: push.output || commit.output }
  }
  return { ok: false, error: `unknown personal subcommand: ${sub}` }
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { _: [], root: process.env['MEMHUB_ROOT'] ?? process.cwd() }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) break
    switch (arg) {
      case '--root':
        args.root = argv[i + 1] ?? args.root
        i += 1
        break
      case '--from':
        args.from = argv[i + 1]
        i += 1
        break
      case '--to':
        args.to = argv[i + 1]
        i += 1
        break
      case '--move':
        args.move = true
        break
      case '--workspace':
        args.workspace = argv[i + 1]
        i += 1
        break
      case '--json':
        args.json = true
        break
      case '--limit':
        args.limit = Number(argv[i + 1])
        i += 1
        break
      case '--detail':
        args.detail = argv[i + 1] as 'L0' | 'L1' | 'L2'
        i += 1
        break
      case '--full':
        args.full = true
        break
      case '--channel':
        args.channel = argv[i + 1]
        i += 1
        break
      case '--note':
        args.note = argv[i + 1]
        i += 1
        break
      case '--override':
        args.override = true
        break
      case '--port':
        args.port = Number(argv[i + 1])
        i += 1
        break
      case '--no-open':
        args.open = false
        break
      case '--remote':
        args.remote = argv[i + 1]
        i += 1
        break
      case '--message':
        args.message = argv[i + 1]
        i += 1
        break
      case '--since':
        args.since = argv[i + 1]
        i += 1
        break
      case '--branch':
        args.branch = argv[i + 1]
        i += 1
        break
      case '--home':
        args.home = argv[i + 1]
        i += 1
        break
      case '--no-env':
        args.setEnv = false
        break
      case '--host':
        args.host = argv[i + 1]
        i += 1
        break
      case '--token':
        args.token = argv[i + 1]
        i += 1
        break
      case '--team':
        args.team = argv[i + 1]
        i += 1
        break
      case '--department':
        args.department = true
        break
      case '--team-repo':
        args.teamRepo = argv[i + 1]
        i += 1
        break
      case '--dept-repo':
        args.deptRepo = argv[i + 1]
        i += 1
        break
      case '--domain-tokens':
        args.domainTokens = argv[i + 1]
        i += 1
        break
      case '--run-id':
        args.runId = argv[i + 1]
        i += 1
        break
      case '--run':
        args.runId = argv[i + 1]
        i += 1
        break
      case '--trigger':
        args.trigger = argv[i + 1]
        i += 1
        break
      case '--meta':
        args.meta = argv[i + 1]
        i += 1
        break
      case '--counts':
        args.counts = argv[i + 1]
        i += 1
        break
      case '--error':
        args.error = argv[i + 1]
        i += 1
        break
      case '--set':
        args.set = argv[i + 1]
        i += 1
        break
      case '--input':
        args.input = argv[i + 1]
        i += 1
        break
      case '--no-retire-sources':
        args.retireSources = false
        break
      case '--derived':
        args.derived = argv[i + 1]
        i += 1
        break
      case '--deprecate-derived':
        args.deprecateDerived = true
        break
      case '--deferred':
        args.deferred = true
        break
      case '--until':
        args.until = argv[i + 1]
        i += 1
        break
      case '--feedback':
        args.feedback = argv[i + 1]
        i += 1
        break
      case '--repair-id':
        args.repairId = argv[i + 1]
        i += 1
        break
      case '--no-reject-pending':
        args.rejectPending = false
        break
      case '--no-rollback-approved':
        args.rollbackApproved = false
        break
      default:
        args._.push(arg)
    }
  }
  return args
}

/** Open the URL in the OS default browser (best effort, never throws). */
function openInBrowser(url: string): void {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const spawnArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, spawnArgs, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    console.error(`(自动打开浏览器失败：请手动访问 ${url})`)
  }
}

function out(value: unknown, json?: boolean): void {  if (json) {
    console.log(JSON.stringify(value, null, 2))
  } else {
    console.log(JSON.stringify(value, null, 2))
  }
}

/** Print a failure to stderr; never exits (tests import main directly). */
function fail(error: unknown): void {
  if (error instanceof HubError) {
    console.error(`[${error.code}] ${error.message}`)
    if (error.details !== undefined) console.error(JSON.stringify(error.details))
  } else {
    console.error(error instanceof Error ? error.message : String(error))
  }
}

function requireHub(args: CliArgs): string {
  const root = resolve(args.root)
  if (!isHubInitialized(root)) {
    throw new HubError(ErrorCode.E_HUB_NOT_INITIALIZED, `hub not initialized at ${root} — run \`memhub init --root ${root}\``, { root })
  }
  return root
}

function humanLedger(root: string, record: Record<string, unknown>): void {
  appendLedger(ledgerPath(root), record as never)
}

/** Sentinel: the command keeps the process alive (stdio loop) — caller must not exit. */
export const KEEP_ALIVE = -1

export function main(argv: string[]): number {
  const args = parseArgs(argv)
  const command = args._[0]
  try {
    switch (command) {
      case 'repair': {
        // Replay retired_by_distill ledger links and fix L2/L3 references that
        // still point at sources retired before 1.0.1. Idempotent.
        if (args._[1] !== 'references') {
          throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub repair references [--root <hub>]')
        }
        const root = requireHub(args)
        const retargeted = repairReferencesFromLedger(root, {
          appendLedger: (r, record) => appendLedger(ledgerPath(r), record as never),
        })
        out({ ok: true, retargeted })
        return 0
      }
      case 'migrate': {
        // Move the authoritative hub directory. Default is copy + verify
        // (old path stays as a backup); --move removes it only after verify.
        if (args.from === undefined || args.to === undefined) {
          throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub migrate --from <old-root> --to <new-root> [--move]')
        }
        const result = migrateHub(args.from, args.to, { move: args.move === true })
        out({
          ok: true,
          ...result,
          nextStep: args.move === true
            ? `已迁移；把 DSH 插件配置的 root 设为 ${result.to}；其他工具用 --root 指向新目录（不要设全局 MEMHUB_ROOT）`
            : `已复制并验证；把 DSH 插件配置的 root 设为 ${result.to}，其他工具用 --root 指向新目录；确认无误后再删除旧目录 ${result.from}`,
        }, true)
        return 0
      }
      case 'init': {
        const root = resolve(args.root)
        const result = initHub(root)
        out({ root, ...result })
        return 0
      }
      case 'install': {
        const host = args._[1] as HostTarget | undefined
        if (host === undefined || !(host in HOST_TARGETS)) {
          out({ ok: false, error: `unknown host "${host ?? ''}"`, supported: Object.keys(HOST_TARGETS), usage: 'memhub install <claude-code|opencode|gemini|codex> [--root <hub>] [--home <dir>] [--no-env]' })
          return 1
        }
        // Install-time root resolution: explicit --root > $MEMHUB_ROOT >
        // ~/mem-hub. NEVER the session cwd or the OS temp dir — those are
        // where unconfigured sessions degrade, and they are not persistent
        // locations for a memory hub.
        const explicitRoot = process.argv.includes('--root') ? args.root : undefined
        const root = resolve(explicitRoot ?? process.env['MEMHUB_ROOT'] ?? join(homedir(), 'mem-hub'))
        const result = installHostCommand(host, root, { home: args.home, setEnv: args.setEnv, team: args.team })
        out(result)
        return result.ok ? 0 : 1
      }
      case 'mcp': {
        const root = requireHub(args)
        const state = createState(root, args.workspace)
        serveStdio(state)
        return KEEP_ALIVE
      }
      case 'serve': {
        const root = requireHub(args)
        const state = createApiState(root, args.workspace)
        const port = args.port ?? 7777
        // Central mode (ADR-0018): --host 0.0.0.0 --token <secret> exposes
        // real-time read-side search to remote consumers (open) while
        // gating every write behind the token (controlled). Without
        // --token, writes stay open too — only safe on loopback.
        const tokenArg = args.token ?? (() => {
          const tokenFile = join(root, 'records', 'server-token')
          try {
            return existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() || undefined : undefined
          } catch {
            return undefined
          }
        })()
        const token = tokenArg !== '' ? tokenArg : undefined
        const host = args.host
        // ADR-0021: per-domain write credentials, `domainId=token,domainId2=token2`.
        const domainTokens: Record<string, string> | undefined = args.domainTokens !== undefined
          ? Object.fromEntries(args.domainTokens.split(',').map((kv) => kv.split('=') as [string, string]).filter((kv) => kv.length === 2 && kv[0] !== '' && kv[1] !== ''))
          : undefined
        const server = startServer(state, { port, ...(host !== undefined ? { host } : {}), ...(token !== undefined ? { authToken: token } : {}), ...(domainTokens !== undefined && Object.keys(domainTokens).length > 0 ? { domainTokens } : {}) })
        // Port 0 resolves asynchronously — print inside the listening event.
        server.on('listening', () => {
          const url = serverUrl(server)
          const exposed = host !== undefined && host !== '127.0.0.1' && host !== 'localhost'
          console.error(`memhub console: ${url}  (hub: ${root})`)
          if (exposed) console.error(token !== undefined ? '中央模式：读取放开（/api/search 实时检索），写入需 Bearer token' : '警告：监听非回环地址但未配置 --token —— 写端点对所有人生效，尽快加 --token')
          console.error('保持此终端窗口开启 —— 关闭终端即停止控制台。按 Ctrl+C 退出。')
          if (args.open !== false && !exposed) openInBrowser(url)
        })
        server.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRINUSE') {
            console.error(`[EADDRINUSE] 端口 ${port} 已被占用 —— 换一个端口：memhub serve --port 8080`)
          } else {
            console.error(`[serve error] ${error.message}`)
          }
          process.exit(1)
        })
        const shutdown = () => {
          server.close()
          process.exit(0)
        }
        process.on('SIGINT', shutdown)
        process.on('SIGTERM', shutdown)
        return KEEP_ALIVE
      }
      case 'search': {
        const root = requireHub(args)
        const query = args._.slice(1).join(' ')
        if (query === '') throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub search <query> [--detail L0|L1|L2] [--limit n]  (query may be an exact id like API-000001 or API-000001@v2)')
        const state = createState(root, args.workspace)
        const hits = search(state.index, query, {
          workspaceId: state.workspace.workspaceId,
          // ADR-0019: --team widens the viewer to a team domain (global ∪ team ∪ project).
          teamId: args.team,
          detail: args.detail ?? 'L1',
          limit: args.limit,
        })
        out({ hits, workspace: state.workspace.workspaceId, team: args.team ?? null }, args.json)
        return 0
      }
      case 'get': {
        const root = requireHub(args)
        const id = args._[1]
        if (id === undefined) throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub get <ID> [--full]')
        const entry = getEntry(root, id)
        out({ frontmatter: entry.frontmatter, body: args.full === true ? entry.body : undefined, path: entry.path }, args.json)
        return 0
      }
      case 'status': {
        const root = requireHub(args)
        const workspace = resolveWorkspace(process.cwd(), args.workspace)
        const index = buildIndex(root, () => new Date().toISOString())
        out(
          {
            hubRoot: root,
            workspace,
            lock: lockInfo(root),
            metrics: emptyMetrics(index),
            acceptedCount: listEntries(root).length,
            pendingCount: listProposals(root).length,
          },
          true,
        )
        return 0
      }
      case 'inbox': {
        const root = requireHub(args)
        const sub = args._[1] ?? 'list'
        if (sub === 'list') {
          // ADR-0021: large-team triage — reviewers filter their own domain.
          // Deferred (待确认) proposals are a separate reference queue; default
          // list shows the active queue, `--deferred` shows the parked one.
          const domainFilter = args.team
          const proposals = listProposals(root)
            .filter((p) => (args.deferred === true ? isProposalDeferred(p) : !isProposalDeferred(p)))
            .map((p) => ({
              id: p.id,
              title: p.frontmatter.title,
              type: p.frontmatter.type,
              domain: p.frontmatter.scope.level === 'domain' ? p.frontmatter.scope.domainId : null,
              reviewState: isProposalDeferred(p) ? 'deferred' : 'open',
              deferReason: typeof p.frontmatter.extra['defer_reason'] === 'string' ? p.frontmatter.extra['defer_reason'] : '',
              deferUntil: typeof p.frontmatter.extra['defer_until'] === 'string' ? p.frontmatter.extra['defer_until'] : null,
              origin: typeof p.frontmatter.extra['origin'] === 'string' ? p.frontmatter.extra['origin'] : null,
              path: p.path,
            }))
            .filter((p) => domainFilter === undefined || p.domain === domainFilter)
          out({ proposals, domain: domainFilter ?? null, deferred: args.deferred === true }, true)
          return 0
        }
        if (sub === 'defer' || sub === 'reopen') {
          const ids = args._.slice(2)
          if (ids.length === 0) throw new HubError(ErrorCode.E_VALIDATION, `usage: memhub inbox ${sub} <PRO-id> [more-ids...] [--note reason] [--until iso]`)
          const acquired = acquireLock(root)
          if (!acquired.ok) throw new HubError(ErrorCode.E_READONLY, 'another writer holds the lease', { holder: acquired.holder })
          try {
            assertFencing(root, acquired.lock?.token ?? '')
            const results = ids.map((id) => {
              try {
                if (sub === 'defer') {
                  deferProposal(root, id, args.note ?? '待确认（CLI 标记）', { appendLedger: humanLedger }, {
                    ...(args.until !== undefined ? { until: args.until } : {}),
                    actor: 'cli-human',
                  })
                  return { proposalId: id, deferred: true }
                }
                reopenProposal(root, id, { appendLedger: humanLedger }, 'cli-human')
                return { proposalId: id, reopened: true }
              } catch (error) {
                return { proposalId: id, error: error instanceof Error ? error.message : String(error) }
              }
            })
            out(results.length === 1 ? results[0] : { count: results.length, results }, true)
            return results.some((r) => 'error' in r) ? 1 : 0
          } finally {
            releaseLock(root, acquired.lock?.token ?? '')
          }
        }
        // Multiple ids are accepted: `memhub inbox approve PRO-1 PRO-2 ...` —
        // the human reviews the list first, then commits a batch in one line.
        // Each id is committed independently; a failure on one never rolls
        // back the others (per-entry results come back for auditing).
        const proposalIds = args._.slice(2)
        if (proposalIds.length === 0) throw new HubError(ErrorCode.E_VALIDATION, `usage: memhub inbox ${sub} <PRO-id> [more-ids...]`)
        if (sub === 'reject') {
          const results = proposalIds.map((pid) => {
            humanLedger(root, { type: 'proposal.rejected', proposalId: pid, note: args.note, at: new Date().toISOString() })
            // A rejected proposal must leave the inbox — audit-only reject would
            // leave the file behind and the queue never drains.
            try {
              unlinkSync(join(root, 'pending', `${pid}.md`))
            } catch {
              // already gone — ledger still records the decision
            }
            return { rejected: pid }
          })
          out(results.length === 1 ? results[0] : { count: results.length, results }, true)
          return 0
        }
        if (sub !== 'approve') throw new HubError(ErrorCode.E_VALIDATION, `unknown inbox subcommand: ${sub}`)
        const state = createState(root, args.workspace)
        const acquired = acquireLock(root)
        if (!acquired.ok) throw new HubError(ErrorCode.E_READONLY, 'another writer holds the lease', { holder: acquired.holder })
        const approved: Array<{
          knowledgeId: string
          version: number
          path: string
          git: string | null
          proposalId: string
          derivedFrom?: string[]
          retiredSources?: string[]
        }> = []
        const failed: Array<{ proposalId: string; error: string; hint?: string }> = []
        try {
          assertFencing(root, acquired.lock?.token ?? '')
          const proposals = listProposals(root)
          for (const proposalId of proposalIds) {
            try {
              // Human-carried channel: the person typed this command.
              requireApproval('cli-human', {
                id: proposalId,
                ledgerAppend: (record) => humanLedger(root, record),
              })
              const proposal = proposals.find((p) => p.id === proposalId)
              if (proposal === undefined) throw new HubError(ErrorCode.E_NOT_FOUND, `pending proposal not found: ${proposalId}`)
              // Single shared approval implementation (store.commitProposal):
              // honors supersedes/origin_id — a revision with the same title
              // bumps the target's version instead of tripping the dedup guard.
              // D06: a revision based on a stale version is isolated as a
              // dispute (nothing written) unless --override is given.
              const committed = commitProposal(root, proposal, { readSequences, writeSequences, appendLedger: humanLedger }, {
                channel: 'cli-human',
                note: args.note,
                override: args.override,
                ...(args.retireSources === false ? { retireSources: false } : {}),
              })
              if ('disputed' in committed && committed.disputed) {
                failed.push({ proposalId, error: committed.reason, hint: committed.hint })
                continue
              }
              // Keep the inbox honest: a committed proposal must leave the
              // pending queue (the serve-panel approve path does this too).
              const gitCommit = autoCommit(root, `approve: ${committed.knowledgeId}@v${committed.version} ${proposal.frontmatter.title}`)
              approved.push({
                proposalId,
                knowledgeId: committed.knowledgeId,
                version: committed.version,
                path: committed.path,
                git: gitCommit.committed ? `committed${gitCommit.detail ? ': ' + gitCommit.detail : ''}` : 'skipped (not a git repo)',
                ...(committed.derivedFrom !== undefined ? { derivedFrom: committed.derivedFrom } : {}),
                ...(committed.retiredSources !== undefined ? { retiredSources: committed.retiredSources } : {}),
              })
            } catch (error) {
              failed.push({ proposalId, error: error instanceof Error ? error.message : String(error) })
            }
          }
          out(approved.length === 1 && failed.length === 0 ? { ...approved[0] } : { approved: approved.length, failed: failed.length, results: approved, errors: failed }, true)
          if (approved.length > 0) {
            // 与面板审核路径对齐（server.ts approve）：人工审核通过后主动推送
            // GitHub 备份（同步）。腾讯数据面仅在「实时推送」开启时自动推
            // （默认手动——审核后不自动推，由用户在面板/CLI 一键选择推送）。
            try { pushBackupGit(root) } catch { /* best-effort */ }
            const tc = readTencentConfig(root)
            const realtimeOn = tc.enabled && tc.autoPush === true && hasTencentKey(root) && (tc.pushPersonal || (tc.admin && tc.pushTeam))
            if (realtimeOn) {
              pendingHubSync = (async () => {
                try {
                  await Promise.race([tencentPush(root, { mode: 'auto' }), new Promise((r) => setTimeout(r, 30_000))])
                } catch {
                  // tencent-state.json 已记录失败，下次触发再试。
                }
                return failed.length === 0 ? 0 : 1
              })()
              return KEEP_ALIVE
            }
          }
          return failed.length === 0 ? 0 : 1
        } finally {
          releaseLock(root, acquired.lock?.token ?? '')
        }
      }
      case 'propose': {
        // Portable propose channel (ADR-0011/0031): a scheduler platform that
        // has a model but no MCP can still create PENDING candidates. This is
        // explicitly NOT an approval path — nothing lands in knowledge/.
        const root = requireHub(args)
        if (args.input === undefined || args.input === '') {
          throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub propose --root <hub> --input <proposals.json> [--workspace id]\n  JSON: one proposal object, an array, or {"proposals":[...]}; origin="distill" requires originId')
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(readFileSync(resolve(args.input), 'utf8'))
        } catch (error) {
          throw new HubError(ErrorCode.E_VALIDATION, `cannot read proposal JSON: ${error instanceof Error ? error.message : String(error)}`, { input: args.input })
        }
        const items: unknown[] = Array.isArray(parsed)
          ? parsed
          : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { proposals?: unknown[] }).proposals)
            ? ((parsed as { proposals: unknown[] }).proposals)
            : [parsed]
        const allowed = new Set(['decision', 'constraint', 'knowledge', 'api-catalog', 'process', 'open-questions', 'runtime-base', 'playbooks', 'assets'])
        const workspace = resolveWorkspace(process.cwd(), args.workspace)
        const acquired = acquireLock(root)
        if (!acquired.ok) throw new HubError(ErrorCode.E_READONLY, 'another writer holds the lease', { holder: acquired.holder })
        const token = acquired.lock?.token ?? ''
        const results: Array<Record<string, unknown>> = []
        try {
          assertFencing(root, token)
          for (const [index, raw] of items.entries()) {
            try {
              if (typeof raw !== 'object' || raw === null) throw new HubError(ErrorCode.E_VALIDATION, `proposal[${index}] must be an object`)
              const item = raw as Record<string, unknown>
              const type = String(item['type'] ?? '')
              if (!allowed.has(type)) throw new HubError(ErrorCode.E_VALIDATION, `proposal[${index}] has invalid type ${JSON.stringify(type)}`)
              const title = String(item['title'] ?? '').trim()
              const summary = String(item['summary'] ?? '').trim()
              const body = String(item['body'] ?? '').trim()
              if (title === '' || summary === '' || body === '') {
                throw new HubError(ErrorCode.E_VALIDATION, `proposal[${index}] requires non-empty title, summary and body`)
              }
              const origin = typeof item['origin'] === 'string' && item['origin'] !== '' ? item['origin'] : undefined
              const originId = typeof item['originId'] === 'string' && item['originId'] !== '' ? item['originId'] : undefined
              if (origin === 'distill' && originId === undefined) {
                throw new HubError(ErrorCode.E_VALIDATION, `proposal[${index}] origin="distill" requires originId (RUN-xxxx) so the batch groups in 蒸馏审核`)
              }
              const sourceRefs = Array.isArray(item['sourceRefs']) ? (item['sourceRefs'] as unknown[]).map(String) : []
              const tags = Array.isArray(item['tags']) ? (item['tags'] as unknown[]).map(String) : []
              const supersedes = Array.isArray(item['supersedes']) ? (item['supersedes'] as unknown[]).map(String) : []
              const distilledFrom = Array.isArray(item['distilledFrom'])
                ? (item['distilledFrom'] as unknown[]).map(String).map((id) => id.trim()).filter((id) => id !== '')
                : []
              const team = typeof item['team'] === 'string' && item['team'] !== '' ? item['team'] : (args.team ?? '')
              const department = item['department'] === true || args.department === true
              const isPrivate = item['private'] === true
              if (isPrivate) {
                const committed = commitKnowledge(root, {
                  type: type as Parameters<typeof commitKnowledge>[1]['type'],
                  title,
                  summary,
                  scope: { level: 'private' },
                  tags,
                  body,
                  sourceRefs,
                  actor: 'model',
                }, { readSequences, writeSequences, appendLedger: (r, record) => appendLedger(ledgerPath(r), record) })
                results.push({ index, knowledgeId: committed.id, scope: 'private', path: committed.path })
                continue
              }
              const proposal = createProposal(root, {
                type: type as Parameters<typeof createProposal>[1]['type'],
                title,
                summary,
                scope: department ? { level: 'global' } : team !== '' ? { level: 'domain', domainId: team } : { level: 'project', workspaceId: workspace.workspaceId },
                tags,
                body,
                sourceRefs,
                ...(supersedes.length > 0 ? { supersedes } : {}),
                ...(distilledFrom.length > 0 ? { distilledFrom } : {}),
                ...(origin !== undefined ? { origin } : {}),
                ...(originId !== undefined ? { originId } : {}),
                actor: 'model',
              }, { readSequences, writeSequences, appendLedger: (r, record) => appendLedger(ledgerPath(r), record) })
              results.push({
                index,
                proposalId: proposal.id,
                path: proposal.path,
                scope: department ? 'department' : team !== '' ? `team:${team}` : `project:${workspace.workspaceId}`,
                ...(proposal.duplicate !== undefined ? { duplicate: proposal.duplicate } : {}),
                ...(proposal.autoSupersedes !== undefined ? { autoSupersedes: proposal.autoSupersedes } : {}),
              })
            } catch (error) {
              results.push({ index, error: error instanceof Error ? error.message : String(error) })
            }
          }
          const failed = results.filter((r) => r['error'] !== undefined)
          const single = results.length === 1 && results[0] !== undefined && !Array.isArray(parsed)
          out(single ? results[0] : { proposed: results.length - failed.length, failed: failed.length, results }, true)
          return failed.length === 0 ? 0 : 1
        } finally {
          releaseLock(root, token)
        }
      }
      case 'tools': {
        out(Object.keys(TOOLS), true)
        return 0
      }
      case 'validate': {
        const root = requireHub(args)
        const report = validateHub(root)
        out(report, args.json)
        return report.ok ? 0 : 1
      }
      case 'hub': {
        const root = requireHub(args)
        const sub = args._[1]
        const central = args.remote
        if (sub === undefined || central === undefined) {
          throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub hub <push|pull> --remote <central-serve-url> [--since <iso>]')
        }
        // main() is synchronous; hubSync is async — stash the promise so the
        // entry guard can await it (main never blocks an in-process server).
        pendingHubSync = (async () => {
          const result = await hubSync(root, sub, central.replace(/\/$/, ''), args.since, undefined, args.token)
          out(result, args.json)
          return result.ok ? 0 : 1
        })()
        return KEEP_ALIVE
      }
      case 'extract': {
        const root = requireHub(args)
        const sub = args._[1]
        if (sub === 'material') {
          const config = readDistillConfig(root)
          const scopeLine = [
            `scope: destination=${config.scope.destination}${config.scope.domainId !== undefined ? ` (${config.scope.domainId})` : ''}`,
            config.scope.types.length > 0 ? `types=${config.scope.types.join(',')}` : 'types=all',
            config.scope.includeTags.length > 0 ? `includeTags=${config.scope.includeTags.join(',')}` : '',
            config.scope.excludeTags.length > 0 ? `excludeTags=${config.scope.excludeTags.join(',')}` : '',
            `maxCandidates=${config.batch.maxCandidates}`,
            `minEvidenceRefs=${config.thresholds.minEvidenceRefs}`,
            config.model !== null ? `model=${config.model.provider}/${config.model.model}` : 'model=host-default',
          ].filter((s) => s !== '').join('; ')
          const material = buildExtractionMaterial(root, args.since, {
            maxHours: config.window.maxHours,
            maxEvents: config.window.maxEvents,
            instructionExtra: scopeLine,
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
          out(material, true) // always JSON — it is consumed by an agent, not a human
          return 0
        }
        if (sub === 'done') {
          const at = args.since ?? new Date().toISOString()
          writeExtractState(root, at)
          const state = readExtractState(root)
          out({ ok: true, watermark: state.lastExtractedAt, extractionCount: state.extractionCount }, args.json)
          return 0
        }
        throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub extract <material|done> [--since <iso>]\n  material: what changed since the last watermark (feed to your workflow agent)\n  done:     advance the watermark after a successful extraction run')      }
      case 'curate': {
        // ADR-0017: scheduled-extraction governance — dedupe / merge / aging
        // review over the pending queue. Pure analysis; landing stays human.
        const root = requireHub(args)
        const config = readDistillConfig(root)
        const report = analyzeCurate(root, {
          duplicateThreshold: typeof args.limit === 'number' ? args.limit : config.thresholds.duplicateSimilarity,
          mergeThreshold: config.thresholds.mergeSimilarity,
          agingDays: config.thresholds.agingDays,
        })
        // Persist the report so runs are comparable and auditable.
        const reportsDir = join(root, 'reports')
        mkdirSync(reportsDir, { recursive: true })
        const stamp = report.generatedAt.replace(/[:.]/g, '-')
        atomicWrite(join(reportsDir, `curate-${stamp}.json`), JSON.stringify(report, null, 2))
        if (args.json) {
          out({ ...report, reportFile: join('reports', `curate-${stamp}.json`) }, true)
          return 0
        }
        out({
          ok: true,
          proposalsAnalyzed: report.proposalsAnalyzed,
          entriesAnalyzed: report.entriesAnalyzed,
          duplicates: report.duplicates.length,
          merges: report.merges.length,
          aging: report.aging.length,
          fresh: report.fresh.length,
          reportFile: join('reports', `curate-${stamp}.json`),
          nextStep: '打开面板或 memhub inbox list 逐组处理；duplicate 批准时携带 supersedes，aging 复审后 deprecate 或续期',
        })
        return 0
      }
      case 'distill': {
        // ADR-0031: scheduled distillation. The hub owns the schedule, the run
        // record and the review queue; the host agent owns the model. Every
        // subcommand here is safe for a skill to call.
        const root = requireHub(args)
        const sub = args._[1]

        const distillQueueItems = (): Array<Record<string, unknown>> =>
          listProposals(root)
            .filter((p) => p.frontmatter.extra['origin'] === 'distill' && !isProposalDeferred(p))
            .map((p) => ({
              id: p.id,
              type: p.frontmatter.type,
              title: p.frontmatter.title,
              runId: typeof p.frontmatter.extra['origin_id'] === 'string' ? p.frontmatter.extra['origin_id'] : null,
              grade: gradeFor(p.frontmatter.type),
            }))

        if (sub === 'status' || sub === undefined) {
          closeReviewedRuns(root)
          const queue = distillQueueItems()
          const watermark = readExtractState(root).lastExtractedAt
          const status = computeDistillStatus(root, {
            queueDepth: queue.length,
            newEventCount: countLedgerEventsSince(root, watermark),
            repairPending: listRepairs(root, 'pending').length,
          })
          out({ ...status, queue, repairs: listRepairs(root, 'pending') }, args.json)
          return 0
        }
        if (sub === 'due') {
          closeReviewedRuns(root)
          const queue = distillQueueItems()
          const watermark = readExtractState(root).lastExtractedAt
          const status = computeDistillStatus(root, {
            queueDepth: queue.length,
            newEventCount: countLedgerEventsSince(root, watermark),
            repairPending: listRepairs(root, 'pending').length,
          })
          out({ due: status.due, nextAt: status.nextAt, reasons: status.reasons, zeroOutputStreak: status.zeroOutputStreak, repairPending: status.repairPending }, true)
          return status.due ? 0 : 1
        }
        if (sub === 'config') {
          if (args.set !== undefined) {
            const parsed = JSON.parse(args.set as string) as unknown
            const saved = writeDistillConfig(root, parsed)
            const status = computeDistillStatus(root)
            out({ ok: true, config: saved, nextAt: status.nextAt, due: status.due, reasons: status.reasons }, args.json)
            return 0
          }
          out(readDistillConfig(root), true)
          return 0
        }
        if (sub === 'prompt') {
          // Portable task prompt for schedulers that are NOT DSH (multica /
          // cron / CI / any workflow platform). Emits plain text by default so
          // the platform can use it directly as the agent instruction.
          const config = readDistillConfig(root)
          const argv1 = process.argv[1]
          const cliPath = argv1 !== undefined && /cli\.(?:js|ts|mjs)$/.test(argv1) ? argv1 : undefined
          const prompt = portableDistillPrompt(root, config, {
            ...(cliPath !== undefined ? { cliPath } : {}),
            ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
          })
          if (args.json) {
            out({
              prompt,
              config,
              workspace: args.workspace ?? null,
              channels: {
                mcp: { command: 'memhub', args: ['mcp', '--root', root, ...(args.workspace !== undefined ? ['--workspace', args.workspace] : [])] },
                cli: { command: cliPath !== undefined ? `node ${JSON.stringify(cliPath)}` : 'memhub', root, workspace: args.workspace ?? null },
              },
              skillFile: 'skills/memory-distill/SKILL.md',
            }, true)
          } else {
            console.log(prompt)
          }
          return 0
        }
        if (sub === 'queue') {
          closeReviewedRuns(root)
          const items = distillQueueItems()
          const grouped: Record<string, Array<Record<string, unknown>>> = {}
          for (const it of items) {
            const key = typeof it['runId'] === 'string' ? (it['runId'] as string) : '(no-run)'
            ;(grouped[key] ??= []).push(it)
          }
          const batches = Object.entries(grouped).map(([runId, list]) => ({ runId, items: list, run: readRun(root, runId) }))
          out({ total: items.length, batches }, true)
          return 0
        }
        if (sub === 'rollback') {
          const derivedId = (args.derived ?? args._[2] ?? '').trim()
          if (derivedId === '') {
            throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub distill rollback --derived <KNO-id> [--deprecate-derived] [--reason text]')
          }
          const result = rollbackDistill(root, derivedId, {
            deprecateDerived: args.deprecateDerived === true,
            ...(args.note !== undefined ? { reason: args.note } : {}),
          })
          out(result, true)
          return 0
        }
        if (sub === 'repair') {
          const targetRunId = (args.runId ?? args._[2] ?? '').trim()
          const feedback = (args.feedback ?? args.note ?? '').trim()
          if (targetRunId === '' || feedback === '') {
            throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub distill repair --run <RUN-id> --feedback "哪里不符合预期" [--no-reject-pending] [--no-rollback-approved]')
          }
          const repair = requestRepair(root, {
            targetRunId,
            feedback,
            rejectPending: args.rejectPending !== false,
            rollbackApproved: args.rollbackApproved !== false,
          }, { appendLedger: humanLedger })
          out(repair, true)
          return 0
        }
        if (sub === 'run') {
          const action = args._[2]
          const runId = args.runId ?? ''
          if (action === 'list') {
            out({ runs: listRuns(root, 20) }, true)
            return 0
          }
          if (runId === '') throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub distill run <start|finish|fail|list> [--run-id <id>]')
          if (action === 'start') {
            const meta = args.meta !== undefined ? (JSON.parse(args.meta) as Record<string, unknown>) : {}
            const started = startRunRecord(root, {
              runId,
              ...(args.trigger !== undefined ? { trigger: args.trigger } : {}),
              ...(typeof meta['model'] === 'string' ? { model: meta['model'] as string } : {}),
              ...(typeof meta['promptVersion'] === 'string' ? { promptVersion: meta['promptVersion'] as string } : {}),
              ...(args.repairId !== undefined ? { repairId: args.repairId } : {}),
            })
            out({ ok: true, resumed: started.resumed, run: started.run }, args.json)
            return 0
          }
          const existing = readRun(root, runId)
          if (existing === null) throw new HubError(ErrorCode.E_NOT_FOUND, `distill run not found: ${runId}`, { runId })
          if (action === 'finish') {
            const raw = args.counts !== undefined ? (JSON.parse(args.counts) as Record<string, unknown>) : {}
            const counts = (key: string): number => {
              const v = Number(raw[key] ?? 0)
              return Number.isFinite(v) && v > 0 ? v : 0
            }
            const run = finishRunRecord(root, runId, {
              candidates: counts('candidates'),
              proposed: counts('proposed'),
              approved: counts('approved'),
              rejected: counts('rejected'),
              deferred: counts('deferred'),
              autoPromoted: counts('autoPromoted'),
            })
            out({ ok: true, run, watermarkAfter: run.watermarkAfter }, args.json)
            return 0
          }
          if (action === 'fail') {
            const run = failRunRecord(root, runId, args.error ?? 'unspecified failure')
            out({ ok: true, run }, args.json)
            return 0
          }
          throw new HubError(ErrorCode.E_VALIDATION, `unknown distill run action: ${String(action)}`)
        }
        throw new HubError(
          ErrorCode.E_VALIDATION,
          'usage: memhub distill <status|due|config|prompt|run|queue|rollback|repair>\n  status: config + next trigger + due + last run + queue depth\n  due:    exit 0 when a run is due\n  config: print (or --set <json> patch) the schedule\n  prompt: self-contained prompt for a non-DSH scheduler\n  run:    start|finish|fail|list — give each extraction a run identity\n  queue:  distill-origin proposals grouped by run (the second review queue)\n  rollback: restore L1 sources retired by a distilled entry\n  repair: reject a bad batch, roll back its entries, enqueue a repair run',
        )
      }
      case 'sync': {
        const root = requireHub(args)
        const sub = args._[1]
        if (sub === undefined) throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub sync <status|init|push|pull> [--remote url] [--message text]')
        const result = syncCommand(root, sub, args.remote, args.message, args.branch)
        out(result, args.json)
        return result.ok ? 0 : 1
      }
      case 'team': {
        // ADR-0023 team scaffolding: the admin hub aggregates team -> dept.
        // The admin starts from nothing — auto-create the hub (idempotent).
        initHub(args.root ?? process.cwd())
        const root = requireHub(args)
        const sub = args._[1]
        if (sub === undefined) throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub team <init|aggregate> [--team-repo url] [--dept-repo url]')
        const result = teamCommand(root, sub, args.teamRepo, args.deptRepo)
        out(result, args.json)
        return result.ok ? 0 : 1
      }
      case 'personal': {
        // ADR-0024 personal tier: per-user private cloud repo mirror.
        initHub(args.root ?? process.cwd())
        const root = requireHub(args)
        const sub = args._[1]
        if (sub === undefined) throw new HubError(ErrorCode.E_VALIDATION, 'usage: memhub personal <init|sync> [--remote url]')
        const result = personalCommand(root, sub, args.remote)
        out(result, args.json)
        return result.ok ? 0 : 1
      }
      case 'tencent': {
        // ADR-0035: TencentDB 数据面 — 个人→私仓（本人），共享层→公共仓（仅 admin）。
        const root = requireHub(args)
        const sub = args._[1] ?? 'status'
        const opt = (name: string): string | undefined => {
          const idx = argv.indexOf(name)
          return idx >= 0 ? argv[idx + 1] : undefined
        }
        const flag = (name: string): boolean | undefined => {
          if (argv.includes(`--${name}`)) return true
          return argv.includes(`--no-${name}`) ? false : undefined
        }
        if (sub === 'config') {
          const key = opt('--key')
          if (key !== undefined) setTencentKey(root, key)
          const config = saveTencentConfig(root, {
            ...(opt('--url') !== undefined ? { url: opt('--url') as string } : {}),
            ...(opt('--user') !== undefined ? { userId: opt('--user') as string } : {}),
            ...(opt('--team') !== undefined ? { teamId: opt('--team') as string } : {}),
            ...(opt('--agent') !== undefined ? { agentId: opt('--agent') as string } : {}),
            ...(opt('--service') !== undefined ? { serviceId: opt('--service') as string } : {}),
            ...(flag('enabled') !== undefined ? { enabled: flag('enabled') as boolean } : {}),
            ...(flag('admin') !== undefined ? { admin: flag('admin') as boolean } : {}),
            ...(flag('push-personal') !== undefined ? { pushPersonal: flag('push-personal') as boolean } : {}),
            ...(flag('push-team') !== undefined ? { pushTeam: flag('push-team') as boolean } : {}),
            ...(flag('auto-push') !== undefined ? { autoPush: flag('auto-push') as boolean } : {}),
          })
          out({ ok: true, config: { ...config, apiKey: undefined }, hasKey: hasTencentKey(root) }, args.json)
          return 0
        }
        if (sub === 'log') {
          const limit = Number(opt('--limit') ?? 20) || 20
          const records = tencentLog(root, limit)
          out({ ok: true, records }, args.json)
          return 0
        }
        if (sub !== 'status' && sub !== 'push' && sub !== 'pull') {
          throw new HubError(
            ErrorCode.E_VALIDATION,
            'usage: memhub tencent <status|push|pull|log|config> [--url url] [--user id] [--team id] [--agent id] [--key user_key] [--enabled|--no-enabled] [--admin|--no-admin] [--push-personal|--no-push-personal] [--push-team|--no-push-team] [--auto-push|--no-auto-push] [--target private|team|all]',
          )
        }
        pendingHubSync = (async () => {
          const options: TencentPushOptions = { mode: 'manual' }
          if (sub === 'push') {
            const target = opt('--target')
            if (target === 'private' || target === 'team' || target === 'all') options.target = target
          }
          const result = sub === 'push' ? await tencentPush(root, options) : sub === 'pull' ? await tencentPull(root) : await tencentStatus(root)
          out(result, args.json)
          return (result as { ok: boolean }).ok === false ? 1 : 0
        })()
        return KEEP_ALIVE
      }
      case 'publish': {
        // ADR-0015: the outbound API is the team's own to define — either a
        // configurable HTTP endpoint or their own script (which may call the
        // Tencent memory-hub API however it evolves). memhub never hardcodes it.
        const root = requireHub(args)
        const ids = args._.slice(1)
        pendingHubSync = (async () => {
          const result = await publishCommand(root, ids)
          out(result, args.json)
          return result.ok ? 0 : 1
        })()
        return KEEP_ALIVE
      }
      case 'help':
      case undefined:
        printHelp()
        return 0
      default:
        console.error(`unknown command: ${command}`)
        printHelp()
        return 1
    }
  } catch (error) {
    fail(error)
    return 1
  }
}

function git(root: string, argv: string[]): { ok: boolean; output: string } {
  const result = spawnSync('git', argv, { cwd: root, encoding: 'utf8' })
  if (result.error !== undefined) {
    return { ok: false, output: `git not available: ${(result.error as Error).message}` }
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  return { ok: result.status === 0, output }
}

// ---------------------------------------------------------------------------
// ADR-0012 hub-to-hub sync: one resident `memhub serve` is the authority.
// push  = local approved entries become PROPOSALS on the central hub
//         (central inbox = the review gate; approve = merge, reject = no)
// pull  = central-approved entries apply locally by version comparison
// HTTP is async in-process: spawnSync would block this event loop, which
// deadlocks any hubSync invoked from a process that also hosts a server.
// ---------------------------------------------------------------------------

interface PushState { lastPushedAt: string }
interface PullState { lastPulledAt: string }

function readJsonState<T extends object>(root: string, file: string, fallback: T): T {
  const path = join(root, 'records', file)
  if (!existsSync(path)) return fallback
  try {
    return { ...fallback, ...(JSON.parse(readFileSync(path, 'utf8')) as object) } as T
  } catch {
    return fallback
  }
}

function writeJsonState(root: string, file: string, value: object): void {
  atomicWrite(join(root, 'records', file), JSON.stringify(value, null, 2) + '\n')
}

const PUSH_STATE_FILE = 'hub-push-state.json'
const PULL_STATE_FILE = 'hub-pull-state.json'

interface HubFetchResult { ok: boolean; status: number; body: Record<string, unknown> }

/** Injectable for tests; production hits the central hub over HTTP. */
export type HubFetch = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<HubFetchResult>

const hubFetchHttp: HubFetch = async (url, init) => {
  const r = await fetch(url, {
    method: init?.method,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    body: init?.body,
    signal: AbortSignal.timeout(20000),
  })
  return { ok: r.ok, status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }
}

/**
 * Wrap a HubFetch so every call carries the central hub's write credential
 * (ADR-0018: gated push). Token comes from --token or hub.yaml's
 * publish.header.Authorization line.
 */
function withCentralAuth(fetchImpl: HubFetch, token: string | undefined): HubFetch {
  if (token === undefined || token === '') return fetchImpl
  return async (url, init) => fetchImpl(url, { ...init, headers: { ...(init?.headers ?? {}), authorization: `Bearer ${token}` } })
}

/** Exported for tests: hub-to-hub sync roundtrip (ADR-0012). */
export async function hubSync(
  root: string,
  sub: string,
  central: string,
  since?: string,
  fetchImpl: HubFetch = hubFetchHttp,
  token?: string,
): Promise<{ ok: boolean; [key: string]: unknown }> {
  const authFetch = withCentralAuth(fetchImpl, token)
  if (sub === 'push') {
    const state = readJsonState<PushState>(root, PUSH_STATE_FILE, { lastPushedAt: '' })
    const effectiveSince = since ?? state.lastPushedAt
    const all = listEntries(root, { includeSoftRemoved: false })
    const entries = effectiveSince === '' ? all : all.filter((e) => (e.frontmatter.updated ?? '') > effectiveSince)
    // ADR-0020: private entries never leave their hub — the local owner's
    // decision to keep something private is enforced at the transport layer.
    const shareable = entries.filter((e) => e.frontmatter.scope.level !== 'private')
    const privateCount = entries.length - shareable.length
    if (shareable.length === 0) {
      return { ok: true, pushed: 0, privateSkipped: privateCount, note: 'nothing shareable new since last push' }
    }
    const entries2 = shareable
    const results: Array<{ localId: string; ok: boolean; proposalId?: string; error?: string }> = []
    for (const e of entries2) {
      try {
        const r = await authFetch(`${central}/api/propose`, {
          method: 'POST',
          body: JSON.stringify({
            type: e.frontmatter.type,
            title: e.frontmatter.title,
            summary: e.frontmatter.summary,
            tags: e.frontmatter.tags,
            scope: e.frontmatter.scope, // ADR-0019: team/project scope travels with the entry
            body: splitFrontmatter(readFileSync(e.path, 'utf8'))?.body ?? '',
            sourceRefs: [`hub:${e.frontmatter.id}@v${e.frontmatter.version}`],
            originId: e.frontmatter.id,
            origin: `hub-push:${root.replace(/\\/g, '/').split('/').pop() ?? 'local'}`,
          }),
        })
        const body = r.body as { proposalId?: string; error?: string; duplicate?: boolean }
        if (body.duplicate === true) {
          // ADR-0022: the central intake merged our twin — record as merged, not an error.
          results.push({ localId: e.frontmatter.id, ok: true, proposalId: body.proposalId, error: `duplicate of central ${body.proposalId ?? 'entry'} (merged at intake)` })
          continue
        }
        results.push({ localId: e.frontmatter.id, ok: r.ok, ...(body.proposalId !== undefined ? { proposalId: body.proposalId } : {}), ...(body.error !== undefined ? { error: body.error } : {}) })
      } catch (error) {
        results.push({ localId: e.frontmatter.id, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const pushed = results.filter((r) => r.ok).length
    // F03: advance the watermark ONLY when every shareable entry landed —
    // comparing against entries2.length (the shareable set), not the raw
    // list: a private entry must not block the watermark forever.
    if (pushed === entries2.length) writeJsonState(root, PUSH_STATE_FILE, { lastPushedAt: new Date().toISOString() })
    return { ok: pushed > 0, pushed, total: entries2.length, privateSkipped: privateCount, results, nextStep: 'central inbox review: approve = merge into the central knowledge base' }
  }
  if (sub === 'pull') {
    const state = readJsonState<PullState>(root, PULL_STATE_FILE, { lastPulledAt: '' })
    const effectiveSince = since ?? state.lastPulledAt
    const q = effectiveSince === '' ? '' : `?since=${encodeURIComponent(effectiveSince)}`
    // Remote-down resilience: transport exceptions degrade to an error
    // result (never escape — the hubSync caller must not crash on a dead
    // central hub).
    let listResult: { ok: boolean; status: number; body: Record<string, unknown> }
    try {
      listResult = await authFetch(`${central}/api/entries${q}`, { method: 'GET' })
    } catch (error) {
      return { ok: false, error: `central hub unreachable: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!listResult.ok) return { ok: false, error: `central hub list failed: ${JSON.stringify(listResult.body).slice(0, 200)}` }
    const listed = (listResult.body as { entries?: Array<{ id: string; status: string }> }).entries ?? []
    const applied: string[] = []
    const skipped: string[] = []
    const errors: string[] = []
    for (const listedEntry of listed) {
      if (listedEntry.status !== 'accepted') continue
      try {
        let detail: { ok: boolean; status: number; body: Record<string, unknown> }
        try {
          detail = await authFetch(`${central}/api/entries/${encodeURIComponent(listedEntry.id)}`, { method: 'GET' })
        } catch (error) {
          errors.push(`${listedEntry.id}: detail fetch failed (${error instanceof Error ? error.message : String(error)})`)
          continue
        }
        if (!detail.ok) {
          errors.push(`${listedEntry.id}: detail fetch failed (${detail.status})`)
          continue
        }
        const d = detail.body as { frontmatter: { id: string; version: number; type: string; title: string; summary: string; scope: KnowledgeScopeLike; tags: string[]; updated: string }; body: string }
        let localVersion = 0
        try {
          localVersion = getEntry(root, d.frontmatter.id).frontmatter.version
        } catch {
          localVersion = 0 // not present locally
        }
        if (d.frontmatter.version <= localVersion) {
          skipped.push(d.frontmatter.id)
          continue
        }
        commitKnowledge(
          root,
          {
            ...(localVersion > 0 ? { id: d.frontmatter.id } : {}),
            type: d.frontmatter.type as Parameters<typeof commitKnowledge>[1]['type'],
            title: d.frontmatter.title,
            summary: d.frontmatter.summary,
            scope: d.frontmatter.scope as Parameters<typeof commitKnowledge>[1]['scope'],
            tags: d.frontmatter.tags,
            body: d.body,
            sourceRefs: [`central-hub:${d.frontmatter.id}@v${d.frontmatter.version}`],
            actor: 'remote-hub',
          },
          { readSequences, writeSequences, appendLedger: (r, record) => appendLedger(ledgerPath(r), record) },
        )
        applied.push(`${d.frontmatter.id}@v${d.frontmatter.version}`)
      } catch (error) {
        errors.push(`${listedEntry.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // F03: a PARTIAL failure must not advance the watermark — otherwise the
    // entries that errored can never be retried (they fall behind it). Only
    // a clean pass moves the cursor; a retry re-fetches the failed window.
    if (errors.length === 0) writeJsonState(root, PULL_STATE_FILE, { lastPulledAt: new Date().toISOString() })
    autoCommit(root, `pull: applied ${applied.length} central entries`)
    return { ok: errors.length === 0, applied, skipped, errors, from: effectiveSince || '(beginning)' }
  }
  return { ok: false, error: `unknown hub subcommand: ${sub} (push|pull)` }
}

interface KnowledgeScopeLike { level: string; workspaceId?: string; domainId?: string }

// ---------------------------------------------------------------------------
// publish (ADR-0015): the outbound API is the TEAM'S OWN to define.
// adapter http  → POST {entries:[...]} to publish.endpoint (+ custom headers)
// adapter exec  → run publish.script with the entries JSON on stdin
// adapter none  → publishing disabled (default; config guidance returned)
// ---------------------------------------------------------------------------

interface PublishConfig {
  adapter: string
  endpoint?: string
  headers: Record<string, string>
  env: Record<string, string>
  script?: string
}

function readPublishConfig(root: string): PublishConfig {
  const config = readHubConfig(root)
  const headers: Record<string, string> = {}
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(config)) {
    const header = /^publish\.header\.(.+)$/.exec(key)
    if (header !== null && header[1] !== undefined) headers[header[1]] = value
    const envVar = /^publish\.env\.(.+)$/.exec(key)
    if (envVar !== null && envVar[1] !== undefined) env[envVar[1]] = value
  }
  return {
    adapter: config['publish.adapter'] ?? 'none',
    endpoint: config['publish.endpoint'],
    headers,
    env,
    script: config['publish.script'],
  }
}

const PUBLISH_STATE_FILE = 'publish-state.json'

interface PublishEntryPayload {
  id: string
  version: number
  type: string
  title: string
  summary: string
  scope: KnowledgeScopeLike
  tags: string[]
  updated: string
  sourceRefs: string
  body: string
}

function buildPublishPayload(root: string, ids: string[]): PublishEntryPayload[] {
  const all = listEntries(root, { includeSoftRemoved: false })
  const selected = ids.length > 0 ? all.filter((e) => ids.includes(e.frontmatter.id)) : all
  // F01 (ADR-0024 public-outlet gate): private NEVER leaves the hub through
  // ANY outlet — hubSync filters it, so the generic publish payload must too.
  // No default-public list may send private; gitignore is not the gate.
  return selected
    .filter((e) => e.frontmatter.scope.level !== 'private')
    .map((e) => ({
      id: e.frontmatter.id,
      version: e.frontmatter.version,
      type: e.frontmatter.type,
      title: e.frontmatter.title,
      summary: e.frontmatter.summary,
      scope: e.frontmatter.scope,
      tags: e.frontmatter.tags,
      updated: e.frontmatter.updated ?? '',
      sourceRefs: String(e.frontmatter.extra['source_refs'] ?? ''),
      body: splitFrontmatter(readFileSync(e.path, 'utf8'))?.body ?? '',
    }))
}

export interface PublishTransport {
  (url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<{ ok: boolean; status: number; body: string }>
}

const publishHttpTransport: PublishTransport = async (url, init) => {
  const r = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(30000) })
  return { ok: r.ok, status: r.status, body: (await r.text().catch(() => '')).slice(0, 400) }
}

/** Exported for tests: one-command host registration (`memhub install <host>`). */
export const HOST_TARGETS = {
  'claude-code': 'claude-code',
  opencode: 'opencode',
  gemini: 'gemini',
  codex: 'codex',
} as const

export type HostTarget = keyof typeof HOST_TARGETS

interface InstallOutcome {
  ok: boolean
  host: HostTarget
  configFile: string
  action: 'registered' | 'updated' | 'unchanged'
  envSet: boolean
  hubRoot: string
  backup?: string
  nextStep: string
}

/** Resolve the absolute path of the installed CLI entry (this running file). */
function cliEntryPath(): string {
  const argv1 = process.argv[1] ?? ''
  return isAbsolute(argv1) ? argv1 : resolve(argv1)
}

function jsonWithCommentStrip(raw: string): string {
  // Claude Code config commonly carries // comments; strip line comments before JSON.parse.
  return raw.replace(/^\s*\/\/.*$/gm, '')
}

function readJsonFile(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  return JSON.parse(jsonWithCommentStrip(readFileSync(file, 'utf8'))) as Record<string, unknown>
}

function writeJsonFile(file: string, value: Record<string, unknown>): string {
  const backup = `${file}.bak-memhub`
  if (existsSync(file)) copyFileSync(file, backup)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return backup
}

/**
 * Register `memhub mcp` into a host's MCP config — the "install once, no
 * manual editing" path for OpenCode / Claude Code / gemini-cli. Codex uses
 * TOML, which we do not rewrite programmatically; the outcome points the
 * human at the exact block to paste.
 */
export function installHostCommand(host: HostTarget, root: string, opts: { home?: string; setEnv?: boolean; team?: string } = {}): InstallOutcome {
  const home = opts.home ?? homedir()
  const hubRoot = resolve(root)
  initHub(hubRoot)
  const cliPath = cliEntryPath()
  const mcpArgs = ['mcp', '--root', hubRoot]
  let configFile: string
  let action: InstallOutcome['action'] = 'registered'
  let nextStep = ''

  if (host === 'claude-code') {
    configFile = join(home, '.claude.json')
    const cfg = readJsonFile(configFile)
    const servers = (cfg['mcpServers'] as Record<string, unknown> | undefined) ?? {}
    const entry = { type: 'stdio', command: 'node', args: [cliPath, ...mcpArgs] }
    action = JSON.stringify(servers['memory-hub']) === JSON.stringify(entry) ? 'unchanged' : existsSync(configFile) ? 'updated' : 'registered'
    servers['memory-hub'] = entry
    cfg['mcpServers'] = servers
    const backup = writeJsonFile(configFile, cfg)
    nextStep = '重启 Claude Code 后 `claude mcp list` 应显示 memory-hub ✓ Connected'
    return finishInstall({ ok: true, host, configFile, action, envSet: false, hubRoot, backup, nextStep }, { ...opts, team: opts.team })
  }

  if (host === 'opencode') {
    configFile = join(home, '.config', 'opencode', 'opencode.json')
    const cfg = readJsonFile(configFile)
    const mcp = (cfg['mcp'] as Record<string, unknown> | undefined) ?? {}
    const entry = { type: 'local', enabled: true, command: ['node', cliPath, ...mcpArgs] }
    action = JSON.stringify(mcp['memory-hub']) === JSON.stringify(entry) ? 'unchanged' : existsSync(configFile) ? 'updated' : 'registered'
    mcp['memory-hub'] = entry
    cfg['mcp'] = mcp
    // ADR-0024 remote nodes start with no config dir — create it or the
    // write below fails silently on a fresh opencode install.
    mkdirSync(dirname(configFile), { recursive: true })
    const backup = writeJsonFile(configFile, cfg)
    nextStep = '重启 opencode 后新会话即可调用 memory_* 工具'
    return finishInstall({ ok: true, host, configFile, action, envSet: false, hubRoot, backup, nextStep }, { ...opts, team: opts.team })
  }

  if (host === 'gemini') {
    configFile = join(home, '.gemini', 'settings.json')
    const cfg = readJsonFile(configFile)
    const servers = (cfg['mcpServers'] as Record<string, unknown> | undefined) ?? {}
    const entry = { command: 'node', args: [cliPath, ...mcpArgs] }
    action = JSON.stringify(servers['memory-hub']) === JSON.stringify(entry) ? 'unchanged' : existsSync(configFile) ? 'updated' : 'registered'
    servers['memory-hub'] = entry
    cfg['mcpServers'] = servers
    const backup = writeJsonFile(configFile, cfg)
    nextStep = '重启 gemini-cli 后新会话即可调用 memory_* 工具'
    return finishInstall({ ok: true, host, configFile, action, envSet: false, hubRoot, backup, nextStep }, opts)
  }

  // codex: TOML — no dependency, no rewrite; print the exact block instead.
  configFile = join(home, '.codex', 'config.toml')
  return {
    ok: true,
    host,
    configFile,
    action: 'unchanged',
    envSet: false,
    hubRoot,
    nextStep: `codex 用 TOML 配置（本工具不改写 TOML）。请把以下段落手工加入 ${configFile} 的 [mcp_servers.memory-hub]：\ncommand = "node"\nargs = ["${cliPath}", ${mcpArgs.map((a) => `"${a}"`).join(', ')}]`,
  }
}

function finishInstall(outcome: InstallOutcome, opts: { setEnv?: boolean; team?: string }): InstallOutcome {
  // Persist the hub location for every future shell/host: without it a host
  // without its own root config would fall back to a throwaway temp dir.
  if (opts.setEnv !== false && process.platform === 'win32') {
    try {
      spawnSync('setx', ['MEMHUB_ROOT', outcome.hubRoot], { encoding: 'utf8' })
      if (opts.team !== undefined && opts.team !== '') {
        spawnSync('setx', ['MEMHUB_TEAM', opts.team], { encoding: 'utf8' })
        outcome.nextStep += '；MEMHUB_TEAM=' + opts.team + '（该宿主声明所属团队，团队/部门条目可见）'
      }
      outcome.envSet = true
      outcome.nextStep += '；MEMHUB_ROOT 已写入用户环境变量（新开的终端生效）'
    } catch {
      outcome.nextStep += '；MEMHUB_ROOT 未能自动写入，请手动设置该用户环境变量'
    }
  }
  return outcome
}

/** Exported for tests: ADR-0015 publish with a definable outbound API. */
export async function publishCommand(
  root: string,
  ids: string[],
  transport: PublishTransport = publishHttpTransport,
): Promise<{ ok: boolean; [key: string]: unknown }> {
  const config = readPublishConfig(root)
  if (config.adapter === 'none') {
    return {
      ok: false,
      error: 'no publish outlet configured',
      hint: '在 hub.yaml 里定义你的出口（API 由你们自定义，ADR-0015）：\n  publish.adapter: http + publish.endpoint: <你们的记忆库 API>\n  publish.adapter: exec + publish.script: <你的脚本，stdin 收条目 JSON>\n  publish.adapter: none  # 不发布',
    }
  }
  const entries = buildPublishPayload(root, ids)
  if (entries.length === 0) {
    if (ids.length > 0) return { ok: false, error: `no accepted entry matching: ${ids.join(', ')}` }
    return { ok: true, published: 0, note: 'nothing to publish' }
  }
  const body = JSON.stringify({ entries, publishedAt: new Date().toISOString() }, null, 2)
  let detail = ''
  let delivered = false
  if (config.adapter === 'http') {
    if (config.endpoint === undefined || config.endpoint === '') {
      return { ok: false, error: 'publish.adapter is http but publish.endpoint is not set' }
    }
    // A dead/misbehaving outlet must degrade to an error result — NEVER let
    // the transport exception escape (that is exactly the crash class the
    // direct-to-remote integration suffered: a 404 taking the host down).
    let r: { ok: boolean; status: number; body: string }
    try {
      r = await transport(config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...config.headers }, body })
    } catch (error) {
      return { ok: false, error: `publish transport failed (remote down?): ${error instanceof Error ? error.message : String(error)}`, adapter: config.adapter }
    }
    delivered = r.ok
    detail = `HTTP ${r.status} ${r.body}`
  } else if (config.adapter === 'exec') {
    if (config.script === undefined || config.script === '') {
      return { ok: false, error: 'publish.adapter is exec but publish.script is not set' }
    }
    const scriptPath = join(root, config.script)
    if (!existsSync(scriptPath)) return { ok: false, error: `publish script not found: ${scriptPath}` }
    // Async spawn — NOT spawnSync: a blocked event loop cannot answer any
    // in-process server, and the script's fetches would deadlock (same
    // lesson as hubSync). Inherit the parent environment, then layer
    // publish.env.<NAME> on top (a token can come from the system env so
    // it never lands in hub.yaml).
    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [scriptPath], { cwd: root, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      child.stdin.write(body)
      child.stdin.end()
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
      const timer = setTimeout(() => child.kill('SIGKILL'), 120000)
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ status: code, stdout, stderr })
      })
    })
    delivered = run.status === 0
    detail = run.stdout.trim().slice(0, 400)
    if (!delivered) detail = `${detail}\n${run.stderr.trim().slice(0, 400)}`.trim()
  } else {
    return { ok: false, error: `unknown publish.adapter: ${config.adapter} (http|exec|none)` }
  }
  if (!delivered) return { ok: false, error: `publish failed: ${detail}`, adapter: config.adapter }
  const ts = new Date().toISOString()
  if (ids.length === 0) writeJsonState(root, PUBLISH_STATE_FILE, { lastPublishedAt: ts })
  appendLedger(ledgerPath(root), { ts, actor: 'cli-human', action: 'publish', id: entries.map((e) => e.id).join(','), version: 0, source_refs: [] })
  return {
    ok: true,
    adapter: config.adapter,
    published: entries.length,
    ids: entries.map((e) => e.id),
    detail,
    nextStep: '已发布到你们定义的记忆库出口；水位线已记录，下次增量发布从 lastPublishedAt 开始',
  }
}

/** ADR-0011: the hub root IS a git repository — sync delegates to git. */
/** Exported for tests: git-backed center sync (ADR-0013). */
export function syncCommand(root: string, sub: string, remote?: string, message?: string, branch?: string): { ok: boolean; [key: string]: unknown } {
  ensurePersonalIgnored(root)
  const inside = git(root, ['rev-parse', '--is-inside-work-tree'])
  /** CI/headless hosts have no global git identity; a repository-local neutral
   * identity is required or `git commit` fails and push reports no HEAD. */
  const ensureIdentity = () => {
    if (!git(root, ['config', 'user.email']).ok) git(root, ['config', 'user.email', 'memhub-sync@local'])
    if (!git(root, ['config', 'user.name']).ok) git(root, ['config', 'user.name', 'memhub-sync'])
  }
  if (sub === 'init') {
    if (!inside.ok) {
      const init = git(root, ['init'])
      if (!init.ok) return { ok: false, error: init.output }
    }
    ensureIdentity()
    if (remote !== undefined) {
      const existing = git(root, ['remote', 'get-url', 'origin'])
      if (existing.ok) git(root, ['remote', 'set-url', 'origin', remote])
      else git(root, ['remote', 'add', 'origin', remote])
    }
    // Keep pending/ out of the repository: proposals are a local queue.
    const gitignore = join(root, '.gitignore')
    if (!existsSync(gitignore)) atomicWrite(gitignore, 'pending/\n')
    return { ok: true, action: 'init', nextStep: 'memhub sync push --message "initial memory snapshot"' }
  }
  if (!inside.ok) return { ok: false, error: `hub root is not a git repository — run: memhub sync init --remote <url>` }
  if (sub === 'status') {
    const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const dirty = git(root, ['status', '--porcelain'])
    const remoteUrl = git(root, ['remote', 'get-url', 'origin'])
    return {
      ok: true,
      branch: branch.output || '(none)',
      dirtyFiles: dirty.output === '' ? 0 : dirty.output.split('\n').length,
      remote: remoteUrl.ok ? remoteUrl.output : '(none configured)',
      hint: remoteUrl.ok ? 'memhub sync push / memhub sync pull' : 'memhub sync init --remote <url>',
      federation: federationStatus(root),
    }
  }
  if (sub === 'push') {
    // ADR-0023 federation discipline: pull BEFORE push so the local view
    // (and the ID floor) sees peer entries — otherwise two nodes mint the
    // same ID and a later rebase silently overwrites a peer. Conflicts
    // surface as an explicit failure, never a silent overwrite.
    // Only when the hub actually has an origin (bare repos in tests /
    // pre-init hubs skip the discipline harmlessly).
    const hasOrigin = git(root, ['remote', 'get-url', 'origin']).ok
    if (branch === undefined && git(root, ['remote', 'get-url', 'origin']).ok) {
      // Default to the configured origin when no --remote was passed.
      const prePull = syncCommand(root, 'pull', remote ?? 'origin')
      if (!prePull.ok) return { ok: false, stage: 'pre-pull', error: prePull.output ?? prePull.error }
    }
    if (branch !== undefined) {
      const hasBranch = git(root, ['rev-parse', '--verify', branch])
      const switchTo = hasBranch.ok ? git(root, ['checkout', branch]) : git(root, ['checkout', '-b', branch])
      if (!switchTo.ok) return { ok: false, error: switchTo.output }
    }
    ensureIdentity()
    const add = git(root, ['add', '-A'])
    if (!add.ok) return { ok: false, error: add.output }
    const commit = git(root, ['commit', '-m', message ?? 'memhub sync: memory update'])
    // `--remote` is the write target in federation (member: origin=dept for
    // reads, push target=team). Do not `-u` a raw URL: it would replace the
    // branch's tracking origin.
    const pushTarget = remote ?? 'origin'
    const push = remote !== undefined
      ? git(root, ['push', pushTarget, branch ?? 'HEAD'])
      : branch !== undefined
        ? git(root, ['push', '-u', 'origin', branch])
        : git(root, ['push', '-u', 'origin', 'HEAD'])
    return {
      ok: push.ok,
      committed: commit.ok ? 'yes' : 'nothing to commit',
      pushed: push.ok ? 'yes' : 'no',
      branch: branch ?? '(current)',
      output: push.output || commit.output,
      ...(push.ok && branch !== undefined
        ? { nextStep: `在你的 git 服务上从分支 ${branch} 发起 MR —— 审查意见见 MR，改完再 push 即可；合入后其他人 memhub sync pull 同步` }
        : push.ok
          ? { nextStep: '已推送。团队协作建议：memhub sync push --branch <你的名字>，用 git 服务自带的 MR 审查合入' }
          : {}),
      ...(push.ok ? {} : { hint: 'if the remote uses PR review, open a PR from your branch' }),
    }
  }
  if (sub === 'pull') {
    // ADR-0023 federation: --remote lets a hub pull from ANY repo (a member
    // pulling the department aggregation, an admin pulling a team repo)
    // without making it the tracking origin. Explicit refspec — bare `git
    // pull --rebase` dies when the branch has no upstream (fresh clone).
    const head = git(root, ['rev-parse', 'HEAD'])
    const hasCommit = head.ok
    const branchName = hasCommit ? (git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).output || 'master').trim() : 'master'
    // Always fetch an explicit remote+branch: a fresh hub configured with
    // `sync init --remote <dept>` has no upstream yet, so bare
    // `git pull --rebase` fails with "no tracking information".
    const pull = (() => {
      const target = remote ?? 'origin'
      const fetched = git(root, ['fetch', target, branchName])
      if (!fetched.ok) {
        // ADR-0024: a freshly created remote repo has no ref yet — that
        // is an EMPTY remote, not an error. First push seeds it.
        if (fetched.output.includes("couldn't find remote ref")) return { ok: true, output: '(empty remote — nothing to pull)' }
        return fetched
      }
      return hasCommit ? git(root, ['rebase', 'FETCH_HEAD']) : git(root, ['reset', '--hard', 'FETCH_HEAD'])
    })()
    // Pull only changes FILE mtimes; the titleCache stamps DIRECTORY mtimes,
    // so bump every knowledge dir or a cross-process cache would go stale.
    if (pull.ok) {
      const now = new Date()
      for (const base of [join(root, 'knowledge'), join(root, 'knowledge-private')]) {
        for (const dir of [base, ...Array.from(walkDirsHub(base))]) {
          try {
            utimesSync(dir, now, now)
          } catch {
            // dir vanished mid-walk: harmless
          }
        }
      }
    }
    return { ok: pull.ok, output: pull.output }
  }
  return { ok: false, error: `unknown sync subcommand: ${sub}` }
}

/** ADR-0023 team scaffolding: one admin hub aggregates team repo -> dept repo. */
export function teamCommand(root: string, sub: string, teamRepo?: string, deptRepo?: string): { ok: boolean; [key: string]: unknown } {
  if (sub === 'aggregate') {
    // Department aggregation: pull the team repo, commit, push to the dept
    // repo — ONE command a cron/scheduled task runs daily. Topology comes
    // from hub.yaml (written by `team init`): team-remote / dept-remote.
    const config = readHubConfig(root)
    const teamRemote = config['team-remote']
    const deptRemote = config['dept-remote']
    if (teamRemote === undefined || deptRemote === undefined) {
      return { ok: false, error: 'team-remote / dept-remote not configured — run: memhub team init --team-repo <url> --dept-repo <url>' }
    }
    // The aggregation hub needs its own git working tree (idempotent) with
    // origin pointed at the department repo; team pulls come via --remote.
    syncCommand(root, 'init', deptRemote)
    const pulled = syncCommand(root, 'pull', teamRemote)
    if (!pulled.ok) return { ok: false, stage: 'pull', error: pulled.output ?? pulled.error }
    const pushed = syncCommand(root, 'push', undefined, 'department aggregation (scheduled)')
    return { ok: pushed.ok, stage: 'push', ...(pushed.ok ? {} : { error: pushed.output ?? pushed.error }) }
  }
  if (sub === 'init') {
    // Team admin bootstrap: create the team repo when it is a local bare path,
    // wire this hub as the aggregation node, print member onboarding.
    if (teamRepo === undefined || deptRepo === undefined) {
      return { ok: false, error: 'usage: memhub team init --team-repo <url|path> --dept-repo <url|path>' }
    }
    if (teamRepo.endsWith('.git') && !existsSync(teamRepo)) {
      const bare = git(root, ['init', '--bare', teamRepo])
      if (!bare.ok) return { ok: false, error: bare.output }
    }
    if (deptRepo.endsWith('.git') && !existsSync(deptRepo)) {
      const bare = git(root, ['init', '--bare', deptRepo])
      if (!bare.ok) return { ok: false, error: bare.output }
    }
    const configPath = join(root, 'hub.yaml')
    const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8').replace(/team-remote:.*\n?/g, '').replace(/dept-remote:.*\n?/g, '').trimEnd() + '\n' : ''
    atomicWrite(configPath, `${existing}team-remote: ${teamRepo}\ndept-remote: ${deptRepo}\n`)
    return {
      ok: true,
      teamRepo,
      deptRepo,
      nextStep: 'memhub team aggregate  (挂到调度器每日运行)',
      memberOnboarding: `memhub sync init --root <成员hub> --remote ${teamRepo}`,
    }
  }
  return { ok: false, error: `unknown team subcommand: ${sub}` }
}

function printHelp(): void {
  console.log(`memhub — agent-memory-hub CLI

  memhub init --root <dir>            initialize a hub directory
  memhub migrate --from <old> --to <new> [--move]
                                      copy + verify the whole hub, then switch
                                      DSH plugin root; --move deletes the old
                                      directory only after verification
  memhub repair references [--root <dir>]
                                      replay distill retirement ledger and
                                      retarget L2/L3 scenario_refs/derived_from
                                      (idempotent; for pre-1.0.1 hubs)
  memhub install <host> [--root <dir>] [--home <dir>] [--no-env]
                                      register the MCP server into a host's
                                      config (claude-code | opencode | gemini |
                                      codex); auto-creates the hub, backs up the
                                      host config, sets MEMHUB_ROOT (win)
  memhub mcp --root <dir>             start the MCP stdio server
  memhub serve --root <dir> [--port n] [--no-open]
                                      start the web console (auto-opens your browser;
                                      inbox + knowledge browser + audit; Ctrl+C stops)
  memhub search <query>               search accepted knowledge
      [--detail L0|L1|L2] [--limit n] [--workspace id] [--json]
  memhub get <ID> [--full]            read one entry
  memhub status                       hub/workspace/lock/metrics snapshot
  memhub inbox list                   list pending proposals
  memhub inbox approve <id> [ids...]  approve one or several in one line (fast
                                      review); committed entries leave the queue
  memhub inbox reject <id> [ids...]   reject without landing [--note text]
  memhub inbox approve <PRO-id>       human approval -> knowledge (ledgered);
                                      distilled sources retired unless
                                      --no-retire-sources is passed
  memhub inbox reject <PRO-id>        reject with optional --note
  memhub inbox defer <PRO-id> [--note reason] [--until iso]
                                      park as 待确认 (reference material, NOT
                                      knowledge); excluded from active queues
  memhub inbox reopen <PRO-id>        return a deferred proposal to review
  memhub inbox list [--deferred]      active queue, or the parked reference queue
  memhub propose --input <json>       create PENDING candidates from a JSON file
                                      (one object / array / {"proposals":[...]}).
                                      NEVER lands in knowledge/; the portable
                                      channel for platforms without MCP.
                                      origin="distill" requires originId;
                                      distilledFrom: [ids] records L1 sources.
                                      item.team=<id> → team layer; item.department=true
                                      (or --department) → department/global layer.
  memhub validate                     extraction validation over knowledge/ + pending/
                                      (exit 1 on errors — usable as CI gate)
  memhub extract material [--since]   extraction material since the watermark (JSON for
                                      ANY scheduler's agent: cron / workflow platform / CI)
  memhub extract done [--since iso]   advance the extraction watermark after a run
  memhub curate [--json]              governance for the pending queue: dedupe /
                                      merge / aging review (writes reports/);
                                      schedule it with any cron or DSH task
  memhub distill status [--json]      scheduled-distillation state: config, next
                                      trigger, whether a run is due, last run,
                                      queue depth (ADR-0031)
  memhub distill due [--json]         exit 0 when a run is due, 1 when it is not
                                      (a scheduler uses this instead of parsing)
  memhub distill run start --run-id ID [--trigger schedule|manual|catchup]
                                      open a run record (idempotent by run id)
  memhub distill run finish --run-id ID [--proposed N] [--candidates N]
                                      mark the run staged AND advance the extraction
                                      watermark to the material snapshot time
  memhub distill run fail --run-id ID [--error text]
                                      record a failed run (feeds the silent-
                                      failure counter; watermark is not advanced)
  memhub distill run list [--json]    recent runs, newest first
  memhub distill queue [--json]       distill-origin proposals grouped by run
  memhub distill config [--json]      print the effective schedule config
                                      (schedule / model / scope / thresholds)
  memhub distill config --set <json>  patch the config (structured object, never a
                                      cron string; merges over defaults)
  memhub distill prompt               print a self-contained task prompt for a
                                      NON-DSH scheduler (multica / cron / CI):
                                      MCP + CLI channels, config baked in
  memhub distill rollback --derived <KNO-id> [--deprecate-derived]
                                      restore the L1 sources retired by a
                                      distilled entry (optionally deprecate it)
  memhub distill repair --run <RUN-id> --feedback "哪里不符合预期"
                                      reject the batch, roll back approved
                                      entries, enqueue an automatic repair run
  memhub hub <push|pull> --remote <central-serve-url> [--since iso]
                                      ADR-0012 hub-to-hub sync: push local approved entries
                                      as central proposals (central inbox = review gate);
                                      pull central-approved entries into local knowledge
  memhub sync <status|init|push|pull> [--remote url] [--message text] [--branch name]
                                      THE center: publish knowledge to the team's existing
                                      git service (no dedicated server, ADR-0013); --branch
                                      pushes a personal branch for MR review on the git UI;
                                      serve stays local-only (inbox/browser/audit)
  memhub publish [IDs...]             publish approved entries to YOUR definable outlet
                                      (hub.yaml: publish.adapter http|exec — the API
                                      contract is yours, e.g. the Tencent memory hub)
  memhub tools                        list MCP tool names
  memhub help                         this text
`)
}

/**
 * Entry guard: run the loop when this module IS the invoked entry — either
 * directly (`node dist/cli.js …`) or through the published `bin/memhub.js`
 * launcher. The launcher sets `MEMHUB_CLI_LAUNCHED` because npm runs it as
 * argv[1]; a path check alone made the installed `memhub` command exit 0 with
 * no output (v0.1.57 regression). Bare `memhub` prints usage, so no argument
 * count is required.
 */
const invokedDirectly =
  process.env['MEMHUB_CLI_LAUNCHED'] === '1' ||
  (process.argv[1] !== undefined &&
    (import.meta.url === pathToFileURL(process.argv[1]).href ||
      /[\\/](?:dist[\\/]cli|bin[\\/]memhub)\.js$/.test(process.argv[1])))

/** Set when a command (hub) defers its work to an async continuation. */
let pendingHubSync: Promise<number> | null = null

if (invokedDirectly) {
  const code = main(process.argv.slice(2))
  // TS narrows pendingHubSync to null here (assignment happens inside main);
  // cast through unknown so the async continuation still runs.
  const job = pendingHubSync as unknown as Promise<number> | null
  if (code === KEEP_ALIVE && job !== null) {
    job.then((exitCode) => process.exit(exitCode)).catch(() => process.exit(1))
  } else if (code !== KEEP_ALIVE) {
    process.exit(code)
  }
}

export { createState, handleRpc, type TransportState, readHubConfig, readLedger, registerWorkspace, LEDGER_FILE }


