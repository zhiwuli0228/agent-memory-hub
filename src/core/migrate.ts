/**
 * Hub directory migration — the one operation that moves the authority of a
 * memory hub from one absolute path to another. The copy is staged and
 * verified before it becomes visible; the source is left in place by default
 * (a rollback copy), and `--move` is explicit.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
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
 * The copy goes **entry by entry into the destination folder**, which is
 * created first. That shape is forced by two Windows behaviours confirmed on
 * Windows 11 / Node 24:
 *   - `dirname('D:\memory')` is `'D:\'`, and `mkdir` on a drive root answers
 *     EPERM, so the parent is only created when missing;
 *   - cross-volume `cpSync` onto a destination **directly under a drive root**
 *     fails with `EPERM ... The function is incorrect`, while copying each
 *     child into an already-existing `D:\memory` works.
 * A destination folder the person already created is therefore first-class:
 * its entries are filled in, and the folder itself (owner/ACLs) is never
 * deleted or replaced — the same flow also survives Explorer holding it open.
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
  const destinationCreated = !existsSync(to)
  if (destinationCreated) {
    try {
      mkdirSync(to)
    } catch (error) {
      throw describeFsFailure(error, to, 'could not create')
    }
  }
  const copied: string[] = []
  try {
    for (const name of readdirSync(from)) {
      const target = join(to, name)
      try {
        cpSync(join(from, name), target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
      } catch (error) {
        throw describeFsFailure(error, to, 'could not copy the hub into')
      }
      copied.push(target)
    }
    if (!isHubInitialized(to)) {
      throw new HubError(ErrorCode.E_VALIDATION, 'copy verification failed: hub.yaml/ledger missing in destination')
    }
    const entries = listEntries(to).length
    const proposals = listProposals(to).length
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
    // Leave the destination as close to how we found it as possible: drop only
    // what this call copied, then the folder itself when we created it.
    for (const target of copied.reverse()) {
      try { rmSync(target, { recursive: true, force: true }) } catch { /* keep for inspection */ }
    }
    if (destinationCreated) {
      try { rmSync(to, { recursive: false, force: true }) } catch { /* not empty or already gone */ }
    }
    throw error
  }
}
