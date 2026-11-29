/**
 * Best-effort federation pull (central + personal).
 *
 * Automatic sync is pull-only and never force-resets a diverged local branch:
 * local is the working cache, remote is the supplement. A failed pull is
 * reported, not allowed to destroy local changes.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readFederationRegistry } from './federation-registry.js'

export interface FederationSyncResult {
  ok: boolean
  central: { ok: boolean; output: string } | null
  personal: { ok: boolean; output: string } | null
}

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; output: string } {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30000, env })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function personalGit(root: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync('git', ['--git-dir', join(root, '.git-personal'), '--work-tree', root, ...args], { encoding: 'utf8', timeout: 30000 })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function envFor(sshKeyPath?: string): NodeJS.ProcessEnv | undefined {
  return sshKeyPath ? { ...process.env, GIT_SSH_COMMAND: `ssh -i "${sshKeyPath}" -o IdentitiesOnly=yes` } : undefined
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
  return {
    ok: (centralResult?.ok ?? true) && (personalResult?.ok ?? true),
    central: centralResult,
    personal: personalResult,
  }
}
