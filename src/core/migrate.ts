/**
 * Hub directory migration — the one operation that moves the authority of a
 * memory hub from one absolute path to another. The copy is staged and
 * verified before it becomes visible; the source is left in place by default
 * (a rollback copy), and `--move` is explicit.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { HubError, ErrorCode } from './errors.js'
import { isHubInitialized, LOCK_FILE } from './hub.js'
import { lockInfo } from './lock.js'
import { appendLedger, ledgerPath } from './ledger.js'
import { listEntries, listProposals } from './store.js'

export interface MigrateHubOptions {
  /** Delete the source hub only after the copy is verified (default false). */
  move?: boolean
}

export interface MigrateHubResult {
  from: string
  to: string
  mode: 'copy' | 'move'
  entries: number
  proposals: number
  bytes: number
  migratedAt: string
}

function directorySize(path: string): number {
  let total = 0
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += directorySize(child)
    else if (entry.isFile()) {
      try {
        total += statSync(child).size
      } catch {
        // best-effort size only
      }
    }
  }
  return total
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function nonEmptyDirectory(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    return readdirSync(path).length > 0
  } catch {
    return true
  }
}

/**
 * Copy a hub to `to`, verify the copy, ledger the migration in the new hub,
 * and optionally remove the source. Refuses to overwrite anything.
 */
export function migrateHub(fromInput: string, toInput: string, options: MigrateHubOptions = {}): MigrateHubResult {
  const from = resolve(fromInput)
  const to = resolve(toInput)
  if (from === to) throw new HubError(ErrorCode.E_VALIDATION, 'source and destination are the same directory')
  if (!isHubInitialized(from)) {
    throw new HubError(ErrorCode.E_VALIDATION, `not an initialized memory hub: ${from}`, { from })
  }
  const lock = lockInfo(from)
  if (lock.held && lock.fresh) {
    throw new HubError(ErrorCode.E_READONLY, 'another writer holds the source hub lease; stop it before migrating', { from })
  }
  if (isInside(from, to)) {
    throw new HubError(ErrorCode.E_VALIDATION, 'destination must not be inside the source hub')
  }
  if (nonEmptyDirectory(to)) {
    throw new HubError(ErrorCode.E_VALIDATION, `destination is not empty: ${to}`, { to })
  }
  mkdirSync(dirname(to), { recursive: true })
  const staging = `${to}.migrating-${Date.now().toString(36)}`
  try {
    cpSync(from, staging, { recursive: true, errorOnExist: false, force: false, preserveTimestamps: true })
    if (!isHubInitialized(staging)) {
      throw new HubError(ErrorCode.E_VALIDATION, 'copy verification failed: hub.yaml/ledger missing in destination')
    }
    const entries = listEntries(staging).length
    const proposals = listProposals(staging).length
    if (existsSync(to)) rmSync(to, { recursive: true, force: true })
    renameSync(staging, to)
    // A copied lease belongs to the old process; the new hub must start free.
    try { rmSync(join(to, LOCK_FILE), { force: true }) } catch { /* no lock copied */ }
    const result: MigrateHubResult = {
      from,
      to,
      mode: options.move === true ? 'move' : 'copy',
      entries,
      proposals,
      bytes: directorySize(to),
      migratedAt: new Date().toISOString(),
    }
    // The new hub owns the audit trail; record where it came from.
    appendLedger(ledgerPath(to), {
      type: 'hub.migrated',
      from,
      to,
      mode: result.mode,
      entries,
      proposals,
      at: result.migratedAt,
    })
    if (options.move === true) rmSync(from, { recursive: true, force: true })
    return result
  } catch (error) {
    try {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
    } catch {
      // leave the staging directory for manual inspection
    }
    throw error
  }
}
