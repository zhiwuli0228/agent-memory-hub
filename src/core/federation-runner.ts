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

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; output: string } {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30000, env })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function personalGit(root: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('git', ['--git-dir', join(root, '.git-personal'), '--work-tree', root, ...args], { encoding: 'utf8', timeout: 30000 })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

/** batch: fail fast instead of waiting for a passphrase prompt (auto-push path). */
function envFor(sshKeyPath?: string, batch = false): NodeJS.ProcessEnv | undefined {
  const opts = [`-o IdentitiesOnly=yes`, ...(batch ? ['-o BatchMode=yes'] : [])]
  const cmd = sshKeyPath ? `ssh -i "${sshKeyPath}" ${opts.join(' ')}` : `ssh ${opts.join(' ')}`
  return sshKeyPath || batch ? { ...process.env, GIT_SSH_COMMAND: cmd } : undefined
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
 * a failed push is retried by the next auto-sync cycle.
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
    child.on('exit', () => {
      pushInFlight = false
    })
    child.on('error', () => {
      pushInFlight = false
    })
  } catch {
    pushInFlight = false
  }
}
