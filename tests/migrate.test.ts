import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, createProposal, listProposals } from '../src/core/store.js'
import { ensureParentDirectory, migrateHub } from '../src/core/migrate.js'
import { createApiState, handleApi } from '../src/transport/server.js'
import { main } from '../src/cli.js'
import type { LedgerRecord } from '../src/core/ledger.js'

function helpers() {
  return {
    readSequences,
    writeSequences,
    appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
  }
}

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-migrate-'))
  initHub(root)
  return root
}

describe('hub root migration', () => {
  it('copies and verifies the whole hub, leaves the source, ledgers the move', () => {
    const source = hub()
    const first = commitKnowledge(source, {
      type: 'knowledge', title: '迁移条目', summary: 's', scope: { level: 'global' }, tags: [], body: 'b',
      sourceRefs: ['note: n'], actor: 'human',
    }, helpers())
    createProposal(source, {
      type: 'knowledge', title: '迁移待审', summary: 's', scope: { level: 'global' }, tags: [], body: 'b',
      sourceRefs: ['note: n'],
    }, helpers())
    const target = join(mkdtempSync(join(tmpdir(), 'amh-migrate-target-')), 'new-hub')
    const result = migrateHub(source, target)
    expect(result.mode).toBe('copy')
    expect(result.entries).toBe(1)
    expect(result.proposals).toBe(1)
    expect(existsSync(join(target, 'hub.yaml'))).toBe(true)
    expect(existsSync(join(target, first.path.replace(source, '')))).toBe(true)
    expect(listProposals(target)).toHaveLength(1)
    expect(existsSync(join(source, 'hub.yaml'))).toBe(true)
    const ledger = readLedger(ledgerPath(target)) as Array<Record<string, unknown>>
    expect(ledger.some((r) => r['type'] === 'hub.migrated' && r['from'] === source && r['to'] === target)).toBe(true)
  })

  it('copies entry by entry without a staging sibling', () => {
    // Cross-volume cpSync onto a destination directly under a drive root fails
    // with EPERM on Windows, so the copy is done per entry into the created
    // folder. No `*.migrating-*` sibling may be left behind.
    const source = hub()
    commitKnowledge(source, {
      type: 'knowledge', title: '逐项复制', summary: 's', scope: { level: 'global' }, tags: [], body: 'b',
      sourceRefs: ['note: n'], actor: 'human',
    }, helpers())
    const parent = mkdtempSync(join(tmpdir(), 'amh-migrate-entries-'))
    const target = join(parent, 'fresh')
    const result = migrateHub(source, target)
    expect(result.entries).toBe(1)
    expect(readdirSync(parent)).toEqual(['fresh'])
    expect(readdirSync(target).sort()).toEqual(['hub.yaml', 'journal', 'knowledge', 'pending', 'records', '.gitignore', 'MEMORY-HUB.md', 'history'].sort())
  })

  it('never re-creates an existing parent, including a drive root', () => {
    // Regression: dirname('D:\\memory') is 'D:\\', and Node on Windows refuses
    // mkdir on a drive root with EPERM. Unconditional mkdirSync(parent) made
    // migration to any path directly under a drive root fail with
    // "operation not permitted, mkdir 'D:\\'" — read as "no permission".
    const root = parse(tmpdir()).root
    expect(() => ensureParentDirectory(root)).not.toThrow()
    const missing = join(mkdtempSync(join(tmpdir(), 'amh-migrate-parent-')), 'a', 'b')
    expect(() => ensureParentDirectory(missing)).not.toThrow()
    expect(existsSync(missing)).toBe(true)
  })

  it('refuses an existing non-empty destination and same directory', () => {
    const source = hub()
    const target = mkdtempSync(join(tmpdir(), 'amh-migrate-busy-'))
    writeFileSync(join(target, 'keep.txt'), 'x')
    expect(() => migrateHub(source, target)).toThrow(/not empty/)
    expect(() => migrateHub(source, source)).toThrow(/same directory/)
  })

  it('migrates into a destination folder the person already created', () => {
    // Reported bug: "I created D:\memory, and it still says no permission to
    // create". The old flow deleted the pre-created folder and renamed the
    // staging copy over it — on Windows that fails with EPERM whenever the
    // folder is open in Explorer or is a terminal's current directory, and the
    // raw error read as a permission problem.
    const source = hub()
    commitKnowledge(source, {
      type: 'knowledge', title: '已有目录迁移', summary: 's', scope: { level: 'global' }, tags: [], body: 'b',
      sourceRefs: ['note: n'], actor: 'human',
    }, helpers())
    const parent = mkdtempSync(join(tmpdir(), 'amh-migrate-precreated-'))
    const target = join(parent, 'memory')
    mkdirSync(target)
    const result = migrateHub(source, target)
    expect(result.entries).toBe(1)
    expect(existsSync(join(target, 'hub.yaml'))).toBe(true)
    expect(existsSync(join(target, 'knowledge'))).toBe(true)
    // The folder itself survives (its ACLs/owner belong to the person).
    expect(existsSync(target)).toBe(true)
    // No staging leftovers next to the destination, and the source stays put.
    expect(readdirSync(parent).filter((name) => name.includes('.migrating-'))).toHaveLength(0)
    expect(existsSync(join(source, 'hub.yaml'))).toBe(true)
  })

  it('a pre-created destination works for --move as well', () => {
    const source = hub()
    const parent = mkdtempSync(join(tmpdir(), 'amh-migrate-precreated-move-'))
    const target = join(parent, 'moved')
    mkdirSync(target)
    const result = migrateHub(source, target, { move: true })
    expect(result.mode).toBe('move')
    expect(existsSync(join(target, 'hub.yaml'))).toBe(true)
    expect(existsSync(join(source, 'hub.yaml'))).toBe(false)
  })

  it('--move removes the source only after verification', () => {
    const source = hub()
    const target = join(mkdtempSync(join(tmpdir(), 'amh-migrate-move-')), 'moved')
    const result = migrateHub(source, target, { move: true })
    expect(result.mode).toBe('move')
    expect(existsSync(join(target, 'hub.yaml'))).toBe(true)
    expect(existsSync(join(source, 'hub.yaml'))).toBe(false)
  })

  it('CLI migrate copies and prints the next step', () => {
    const source = hub()
    const target = join(mkdtempSync(join(tmpdir(), 'amh-migrate-cli-')), 'cli-hub')
    expect(main(['migrate', '--from', source, '--to', target])).toBe(0)
    expect(existsSync(join(target, 'hub.yaml'))).toBe(true)
    expect(existsSync(join(source, 'hub.yaml'))).toBe(true)
  })

  it('API migration delegates to the host bridge and reports unsupported standalone', () => {
    const root = hub()
    const calls: string[] = []
    const state = createApiState(root, undefined, undefined, (to) => {
      calls.push(to)
      return { ok: true, root: to, configUpdate: 'pending' }
    })
    const res = handleApi(state, 'POST', '/api/host/root/migrate', { to: 'D:\\mem\\next' })
    expect(res.status).toBe(200)
    expect(calls).toEqual(['D:\\mem\\next'])
    const standalone = createApiState(root)
    const no = handleApi(standalone, 'POST', '/api/host/root/migrate', { to: 'D:\\mem\\next' })
    expect(no.status).toBe(501)
  })
})
