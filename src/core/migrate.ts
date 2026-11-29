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
 * Turn a raw Windows filesystem refusal into something the person can act on.
 * `EPERM`/`EACCES`/`EBUSY` on a directory almost always means "another program
 * holds it" (an Explorer window, a terminal whose current folder it is), not a
 * missing permission — the raw `EPERM: operation not permitted` text reads as
 * "no permission" and sends people to check their disk permissions for nothing.
 */
function describeFsFailure(error: unknown, to: string, hint: string): HubError | unknown {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    return new HubError(
      ErrorCode.E_VALIDATION,
      `${hint} ${to} (${code}). If that folder is open in Explorer, opened in an editor, `
        + 'or is a terminal\'s current directory, close it and retry — otherwise migrate to a path that does not exist yet.',
      { to, code },
    )
  }
  return error
}

/**
 * Create the destination's parent only when it is missing.
 *
 * Calling `mkdirSync(parent, { recursive: true })` unconditionally is the bug
 * behind "I created D:\memory and it still says no permission to create":
 * `dirname('D:\memory')` is `'D:\'`, and Node on Windows answers that call with
 * `EPERM: operation not permitted, mkdir 'D:\'` because a drive root can never
 * be created. Migrating to any path directly under a drive root therefore
 * failed before a single byte was copied.
 * @param dir - directory that must exist afterwards.
 */
export function ensureParentDirectory(dir: string): void {
  if (existsSync(dir)) return
  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    throw describeFsFailure(error, dir, 'could not create the parent folder')
  }
}

/**
 * Copy a hub to `to`, verify the copy, ledger the migration in the new hub,
 * and optionally remove the source. Refuses to overwrite anything.
 *
 * A destination folder the person already created is supported: the verified
 * copy is moved *into* the existing empty folder instead of deleting and
 * replacing it. That is both what people expect ("I made the folder, now point
 * the app at it") and the only flow that works on Windows while Explorer has
 * that folder open — deleting or renaming over it fails with EPERM.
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
  ensureParentDirectory(dirname(to))
  const destinationExists = existsSync(to)
  const staging = `${to}.migrating-${Date.now().toString(36)}`
  try {
    try {
      cpSync(from, staging, { recursive: true, errorOnExist: false, force: false, preserveTimestamps: true })
    } catch (error) {
      throw describeFsFailure(error, to, 'could not copy the hub into')
    }
    if (!isHubInitialized(staging)) {
      throw new HubError(ErrorCode.E_VALIDATION, 'copy verification failed: hub.yaml/ledger missing in destination')
    }
    const entries = listEntries(staging).length
    const proposals = listProposals(staging).length
    if (destinationExists) {
      // Move the verified copy into the folder the person created. Entry-by-entry
      // rename keeps the folder itself (and its ACLs) intact.
      for (const name of readdirSync(staging)) {
        try {
          renameSync(join(staging, name), join(to, name))
        } catch (error) {
          throw describeFsFailure(error, to, 'could not move the verified copy into')
        }
      }
      try { rmSync(staging, { recursive: true, force: true }) } catch { /* empty staging shell */ }
      if (!isHubInitialized(to)) {
        throw new HubError(ErrorCode.E_VALIDATION, `copy verification failed after moving into ${to}`)
      }
    } else {
      try {
        renameSync(staging, to)
      } catch (error) {
        throw describeFsFailure(error, to, 'could not rename the verified copy to')
      }
    }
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
