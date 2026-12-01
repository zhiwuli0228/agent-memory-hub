/**
 * Best-effort federation pull (central + personal) and optional backup push.
 *
 * Automatic sync is pull-only for central/personal and never force-resets a
 * diverged local branch: local is the working cache, remote is the supplement.
 * A failed pull is reported, not allowed to destroy local changes.
 *
 * Backup (role=backup, e.g. GitHub memory-hub-data) is admin-pushed: when
 * autoSync.pushBackup is on, each cycle (and each commit when the panel calls
 * pushBackupAsync) pushes master to that remote. Failure is best-effort.
 *
 * Two entry points, deliberately:
 * - `syncOnce` (sync, spawnSync) — CLI / one-shot commands only. It blocks the
 *   calling thread, which is fine for `memhub sync` but fatal for a long-lived
 *   host (the DSH panel server used to call this on a timer and froze the whole
 *   DSH process whenever the remote SSH port hung).
 * - `syncOnceAsync` (async, spawn + timeout) — every long-lived caller (panel
 *   auto-sync timer, panel "sync now" request). A dead remote can only make
 *   this resolve later, never block the event loop.
 *
 * Hard rules: the background auto-sync timer performs zero network work while
 * `autoSync.enabled` is false (the default), and no remote failure is ever
 * thrown into the host — an unreachable remote only yields `{ok: false}`.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readFederationRegistry } from './federation-registry.js'

export interface FederationSyncResult {
  ok: boolean
  central: { ok: boolean; output: string } | null
  personal: { ok: boolean; output: string } | null
  backup: { ok: boolean; output: string } | null
}

/** Per-git-command ceiling. A hung SSH port must never outlive this. */
export const GIT_TIMEOUT_MS = 30_000

/** Optional overrides, mainly for tests that must not wait the full ceiling. */
export interface FederationSyncOptions {
  timeoutMs?: number
}

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; output: string } {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function personalGit(root: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('git', ['--git-dir', join(root, '.git-personal'), '--work-tree', root, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

/**
 * Kill a child and its descendants. On Windows `child.kill()` only kills the
 * direct process, which would leave the `ssh` that git spawned alive — exactly
 * the orphaned-tunnel-turned-process-leak failure mode we are fixing.
 */
function killProcessTree(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform === 'win32' && child.pid !== undefined) {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', timeout: 5000 })
      return
    }
    child.kill('SIGKILL')
  } catch {
    // already gone
  }
}

/**
 * Run one child process without blocking the event loop. Resolves (never
 * rejects) with `{ok, output}`; a timeout kills the child and is reported as a
 * normal failure so the caller can degrade.
 */
export function runProcessAsync(
  binary: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ ok: boolean; output: string }> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
  return new Promise((resolve) => {
    let done = false
    let output = ''
    let timer: NodeJS.Timeout | undefined
    const finish = (result: { ok: boolean; output: string }): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, output: error instanceof Error ? error.message : String(error) })
      return
    }
    timer = setTimeout(() => {
      killProcessTree(child)
      finish({ ok: false, output: `${output.trim()}\n[timeout after ${timeoutMs}ms]`.trim() })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      output += String(chunk)
    })
    child.on('error', (error: Error) => finish({ ok: false, output: `${output}${error.message}`.trim() }))
    child.on('close', (code: number | null) => finish({ ok: code === 0, output: output.trim() }))
  })
}

/** Same as `runProcessAsync`, for a git invocation (`git <args>`). */
export function runGitAsync(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ ok: boolean; output: string }> {
  return runProcessAsync('git', args, options)
}

/** batch: fail fast instead of waiting for a passphrase prompt (auto-push path). */
function envFor(sshKeyPath?: string, batch = false): NodeJS.ProcessEnv | undefined {
  // ConnectTimeout bounds the TCP handshake; a dead SSH port fails in ~10s
  // instead of hanging until the git ceiling. Applied even without an explicit
  // key so background auto-sync cannot wedge the host on an unreachable port.
  const guarded = [
    '-o ConnectTimeout=10',
    ...(sshKeyPath === undefined ? [] : ['-o IdentitiesOnly=yes']),
    ...(batch ? ['-o BatchMode=yes'] : []),
  ]
  if (sshKeyPath !== undefined) {
    return { ...process.env, GIT_SSH_COMMAND: `ssh -i "${sshKeyPath}" ${guarded.join(' ')}` }
  }
  // Respect a custom SSH wrapper the user already configured (plink, etc.).
  const existing = process.env.GIT_SSH_COMMAND
  if (existing !== undefined && existing.trim() !== '') {
    return batch ? { ...process.env, GIT_SSH_COMMAND: `${existing} ${guarded.join(' ')}` } : undefined
  }
  return { ...process.env, GIT_SSH_COMMAND: `ssh ${guarded.join(' ')}` }
}

function pullCentral(root: string, url: string, sshKeyPath?: string): { ok: boolean; output: string } {
  const fetch = git(root, ['fetch', '--prune', url, 'master'], envFor(sshKeyPath))
  if (!fetch.ok) return fetch
  const head = git(root, ['rev-parse', '--verify', 'HEAD'])
  const reset = head.ok
    ? git(root, ['merge', '--ff-only', 'FETCH_HEAD'])
    : git(root, ['reset', '--hard', 'FETCH_HEAD'])
  return reset
}

function pullPersonal(root: string, url: string, sshKeyPath?: string): { ok: boolean; output: string } {
  if (!existsSync(join(root, '.git-personal'))) return { ok: false, output: 'personal mirror not initialized' }
  const fetch = git(root, ['--git-dir', join(root, '.git-personal'), '--work-tree', root, 'fetch', '--prune', url, 'personal'], envFor(sshKeyPath))
  if (!fetch.ok) return fetch
  const head = personalGit(root, ['rev-parse', '--verify', 'HEAD'])
  return head.ok
    ? personalGit(root, ['merge', '--ff-only', 'personal/personal'])
    : personalGit(root, ['reset', '--hard', 'personal/personal'])
}

/** Blocking variant — CLI only (spawnSync). Long-lived hosts must use `syncOnceAsync`. */
export function syncOnce(root: string): FederationSyncResult {
  const registry = readFederationRegistry(root)
  const central = registry.remotes.find((r) => r.id === registry.active.central) ?? null
  const personal = registry.remotes.find((r) => r.id === registry.active.personal) ?? null
  const centralResult = central && existsSync(join(root, '.git')) ? pullCentral(root, central.url, central.sshKeyPath) : null
  const personalResult = personal ? pullPersonal(root, personal.url, personal.sshKeyPath) : null
  const backupResult = registry.autoSync.pushBackup ? pushBackupGit(root) : null
  return {
    ok: (centralResult?.ok ?? true) && (personalResult?.ok ?? true) && (backupResult?.ok ?? true),
    central: centralResult,
    personal: personalResult,
    backup: backupResult,
  }
}

/* ------------------------------------------------------------------ */
/* async variants (panel timer / panel request path)                   */
/* ------------------------------------------------------------------ */

async function gitRootAsync(root: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<{ ok: boolean; output: string }> {
  return runGitAsync(['-C', root, ...args], { ...(env === undefined ? {} : { env }), ...(timeoutMs === undefined ? {} : { timeoutMs }) })
}

async function personalGitAsync(root: string, args: string[], timeoutMs?: number): Promise<{ ok: boolean; output: string }> {
  return runGitAsync(['--git-dir', join(root, '.git-personal'), '--work-tree', root, ...args], timeoutMs === undefined ? {} : { timeoutMs })
}

async function pullCentralAsync(root: string, url: string, sshKeyPath: string | undefined, timeoutMs?: number): Promise<{ ok: boolean; output: string }> {
  const fetch = await gitRootAsync(root, ['fetch', '--prune', url, 'master'], envFor(sshKeyPath), timeoutMs)
  if (!fetch.ok) return fetch
  const head = await gitRootAsync(root, ['rev-parse', '--verify', 'HEAD'], undefined, timeoutMs)
  return head.ok
    ? gitRootAsync(root, ['merge', '--ff-only', 'FETCH_HEAD'], undefined, timeoutMs)
    : gitRootAsync(root, ['reset', '--hard', 'FETCH_HEAD'], undefined, timeoutMs)
}

async function pullPersonalAsync(root: string, url: string, sshKeyPath: string | undefined, timeoutMs?: number): Promise<{ ok: boolean; output: string }> {
  if (!existsSync(join(root, '.git-personal'))) return { ok: false, output: 'personal mirror not initialized' }
  const fetch = await runGitAsync(
    ['--git-dir', join(root, '.git-personal'), '--work-tree', root, 'fetch', '--prune', url, 'personal'],
    { ...(envFor(sshKeyPath) === undefined ? {} : { env: envFor(sshKeyPath) }), ...(timeoutMs === undefined ? {} : { timeoutMs }) },
  )
  if (!fetch.ok) return fetch
  const head = await personalGitAsync(root, ['rev-parse', '--verify', 'HEAD'], timeoutMs)
  return head.ok
    ? personalGitAsync(root, ['merge', '--ff-only', 'personal/personal'], timeoutMs)
    : personalGitAsync(root, ['reset', '--hard', 'personal/personal'], timeoutMs)
}

async function pushBackupGitAsync(root: string, timeoutMs?: number): Promise<{ ok: boolean; output: string } | null> {
  const registry = readFederationRegistry(root)
  if (!registry.autoSync.pushBackup) return null
  const backup = registry.remotes.find((r) => r.role === 'backup')
  if (!backup) return null
  return gitRootAsync(root, ['push', backup.url, 'HEAD:master'], envFor(backup.sshKeyPath, true), timeoutMs)
}

/**
 * Non-blocking `syncOnce`. Never throws: every remote failure (404, dead
 * port, timeout, missing key) becomes `ok: false` in the result so the caller
 * can log and move on.
 *
 * Gating is the caller's job: the panel auto-sync timer reads
 * `autoSync.enabled` (default false) before calling this, so the default
 * install performs zero network work; the panel's explicit "sync now" button
 * calls it regardless — that is a human action, not a background dependency.
 */
export async function syncOnceAsync(root: string, options: FederationSyncOptions = {}): Promise<FederationSyncResult> {
  const registry = readFederationRegistry(root)
  const timeoutMs = options.timeoutMs
  const central = registry.remotes.find((r) => r.id === registry.active.central) ?? null
  const personal = registry.remotes.find((r) => r.id === registry.active.personal) ?? null
  const centralResult = central && existsSync(join(root, '.git'))
    ? await pullCentralAsync(root, central.url, central.sshKeyPath, timeoutMs)
    : null
  const personalResult = personal ? await pullPersonalAsync(root, personal.url, personal.sshKeyPath, timeoutMs) : null
  const backupResult = registry.autoSync.pushBackup ? await pushBackupGitAsync(root, timeoutMs) : null
  return {
    ok: (centralResult?.ok ?? true) && (personalResult?.ok ?? true) && (backupResult?.ok ?? true),
    central: centralResult,
    personal: personalResult,
    backup: backupResult,
  }
}

/** Push master to the role=backup remote (GitHub backup, admin-pushed). Best-effort. */
export function pushBackupGit(root: string): { ok: boolean; output: string } | null {
  const registry = readFederationRegistry(root)
  if (!registry.autoSync.pushBackup) return null
  const backup = registry.remotes.find((r) => r.role === 'backup')
  if (!backup) return null
  const result = git(root, ['push', backup.url, 'HEAD:master'], envFor(backup.sshKeyPath, true))
  return { ok: result.ok, output: result.output }
}

let pushInFlight = false

/**
 * Fire-and-forget backup push for the panel write paths (approve/update/
 * deprecate): spawns git so the HTTP response is not blocked. Never throws;
 * a failed push is retried by the next auto-sync cycle. A hung push is killed
 * after GIT_TIMEOUT_MS so child processes cannot pile up.
 */
export function pushBackupAsync(root: string): void {
  try {
    const registry = readFederationRegistry(root)
    if (!registry.autoSync.pushBackup || pushInFlight) return
    const backup = registry.remotes.find((r) => r.role === 'backup')
    if (!backup) return
    pushInFlight = true
    const child = spawn('git', ['-C', root, 'push', backup.url, 'HEAD:master'], {
      stdio: 'ignore',
      env: envFor(backup.sshKeyPath, true),
    })
    const timer = setTimeout(() => {
      killProcessTree(child)
    }, GIT_TIMEOUT_MS)
    timer.unref?.()
    const settle = (): void => {
      clearTimeout(timer)
      pushInFlight = false
    }
    child.on('exit', settle)
    child.on('error', settle)
  } catch {
    pushInFlight = false
  }
}
