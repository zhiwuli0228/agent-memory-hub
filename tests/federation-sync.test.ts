import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { commitKnowledge } from '../src/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { main } from '../src/cli.js'
import { syncCommand } from '../src/cli.js'
import { personalCommand } from '../src/cli.js'
import { createApiState, handleApi } from '../src/transport/server.js'
import { federationStatus } from '../src/core/federation.js'
import { configureFederation } from '../src/core/federation-config.js'
import type { LedgerRecord } from '../src/core/ledger.js'

function helpers() {
  return {
    readSequences,
    writeSequences,
    appendLedger: (root: string, record: LedgerRecord) => appendLedger(ledgerPath(root), record),
  }
}

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-fed-'))
  initHub(root)
  return root
}

function bare(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `amh-${name}-`))
  const repo = join(root, 'central.git')
  const r = spawnSync('git', ['init', '--bare', repo], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return repo
}

describe('single central repo federation', () => {
  it('a fresh member pulls a central repo with no local upstream', () => {
    const source = hub()
    commitKnowledge(source, {
      type: 'knowledge', title: 'Central department note', summary: 's', scope: { level: 'global' },
      tags: [], body: 'b', sourceRefs: ['note:n'], actor: 'human',
    }, helpers())
    const central = bare('central')
    expect(syncCommand(source, 'init', central).ok).toBe(true)
    expect(syncCommand(source, 'push', undefined, 'seed').ok).toBe(true)

    const member = hub()
    expect(syncCommand(member, 'init', central).ok).toBe(true)
    const pulled = syncCommand(member, 'pull')
    expect(pulled.ok).toBe(true)
    expect(readFileSync(join(member, 'knowledge', 'department', 'knowledge', 'KNO-000001.md'), 'utf8')).toContain('Central department note')
  })

  it('never commits .git-personal or knowledge-private to the central repo', () => {
    const root = hub()
    const personal = bare('personal')
    expect(personalCommand(root, 'init', personal).ok).toBe(true)
    commitKnowledge(root, {
      type: 'knowledge', title: 'Private note', summary: 's', scope: { level: 'private' },
      tags: [], body: 'b', sourceRefs: ['note:private'], actor: 'human',
    }, helpers())
    commitKnowledge(root, {
      type: 'knowledge', title: 'Shared note', summary: 's', scope: { level: 'global' },
      tags: [], body: 'b', sourceRefs: ['note:shared'], actor: 'human',
    }, helpers())
    expect(personalCommand(root, 'sync').ok).toBe(true)
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.git-personal/')

    const central = bare('central2')
    expect(syncCommand(root, 'init', central).ok).toBe(true)
    const pushed = syncCommand(root, 'push', undefined, 'shared only')
    if (!pushed.ok) throw new Error(JSON.stringify(pushed))
    expect(pushed.ok).toBe(true)
    const tree = spawnSync('git', ['--git-dir', central, 'ls-tree', '-r', '--name-only', 'master'], { encoding: 'utf8' }).stdout
    expect(tree).not.toContain('.git-personal')
    expect(tree).not.toContain('knowledge-private')
  })

  it('reports tier counts and remotes for the panel', () => {
    const root = hub()
    commitKnowledge(root, {
      type: 'knowledge', title: 'Dept', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['note:d'], actor: 'human',
    }, helpers())
    commitKnowledge(root, {
      type: 'knowledge', title: 'Team', summary: 's', scope: { level: 'domain', domainId: 'team-ops' }, tags: [], body: 'b', sourceRefs: ['note:t'], actor: 'human',
    }, helpers())
    commitKnowledge(root, {
      type: 'knowledge', title: 'Private', summary: 's', scope: { level: 'private' }, tags: [], body: 'b', sourceRefs: ['note:p'], actor: 'human',
    }, helpers())
    const status = handleApi(createApiState(root), 'GET', '/api/federation/status')
    expect(status.status).toBe(200)
    const body = status.body as { counts: { personal: number; team: number; department: number } }
    expect(body.counts.personal).toBe(1)
    expect(body.counts.team).toBe(1)
    expect(body.counts.department).toBe(1)
  })

  it('a fresh personal mirror with no private entries syncs without a commit', () => {
    const root = hub()
    const personal = bare('personal-empty')
    expect(personalCommand(root, 'init', personal).ok).toBe(true)
    const synced = personalCommand(root, 'sync')
    expect(synced.ok).toBe(true)
    expect(synced.pushed).toBe('nothing')
  })

  it('personal mirror carries private knowledge only, never shared layers', () => {
    const root = hub()
    const personal = bare('personal-only')
    expect(personalCommand(root, 'init', personal).ok).toBe(true)
    commitKnowledge(root, {
      type: 'knowledge', title: 'Shared', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['note:s'], actor: 'human',
    }, helpers())
    commitKnowledge(root, {
      type: 'knowledge', title: 'Private', summary: 's', scope: { level: 'private' }, tags: [], body: 'b', sourceRefs: ['note:p'], actor: 'human',
    }, helpers())
    const personalSync = personalCommand(root, 'sync')
    if (!personalSync.ok) throw new Error(JSON.stringify(personalSync))
    expect(personalSync.ok).toBe(true)
    const tree = spawnSync('git', ['--git-dir', personal, 'ls-tree', '-r', '--name-only', 'personal'], { encoding: 'utf8' }).stdout
    expect(tree).toContain('knowledge-private/knowledge/')
    expect(tree).not.toContain('knowledge/department/')
  })

  it('exposes remote URL, account and host for the three-tier panel', () => {
    const root = hub()
    expect(syncCommand(root, 'init', 'bob@example.com:/srv/memhub/central.git').ok).toBe(true)
    const status = federationStatus(root)
    expect(status.central.url).toBe('bob@example.com:/srv/memhub/central.git')
    expect(status.central.scheme).toBe('ssh')
    expect(status.central.account).toBe('bob')
    expect(status.central.host).toBe('example.com')
    expect(status.central.path).toBe('/srv/memhub/central.git')
    expect(status.servers[0]?.accounts).toContain('bob')
  })

  it('manually configures central + personal remotes from the panel', () => {
    const root = hub()
    const configured = configureFederation(root, {
      centralUrl: 'bob@example.com:/srv/memhub/central.git',
      personalUrl: 'bob@example.com:/srv/memhub/personal/bob.git',
      centralWeb: 'http://43.138.213.197:3000/lizhiwu/central',
    })
    expect(configured.ok).toBe(true)
    expect(existsSync(join(root, '.git-personal'))).toBe(true)
    const status = federationStatus(root)
    expect(status.centralWeb).toBe('http://43.138.213.197:3000/lizhiwu/central')
    expect(status.central.account).toBe('bob')
    expect(status.central.host).toBe('example.com')
    expect(status.personal.url).toBe('bob@example.com:/srv/memhub/personal/bob.git')
    expect(readFileSync(join(root, 'hub.yaml'), 'utf8')).toContain('personal-remote: bob@example.com:/srv/memhub/personal/bob.git')
  })

  it('manual remote config is reachable through the panel API', () => {
    const root = hub()
    const response = handleApi(createApiState(root), 'POST', '/api/federation/config', {
      centralUrl: 'alice@example.com:/srv/memhub/central.git',
      personalUrl: 'alice@example.com:/srv/memhub/personal/alice.git',
    })
    expect(response.status).toBe(200)
    const body = response.body as { federation?: { central?: { account?: string } } }
    expect(body.federation?.central?.account).toBe('alice')
  })

  it('rejects credentials in a remote URL', () => {
    const root = hub()
    const configured = configureFederation(root, { centralUrl: 'https://user:secret@example.com/central.git' })
    expect(configured.ok).toBe(false)
    expect(configured.error).toContain('密码')
  })

  it('department proposals land in the department layer', () => {
    const root = hub()
    const input = join(root, 'dept.json')
    writeFileSync(input, JSON.stringify({
      type: 'knowledge', title: 'Dept policy', summary: 's', body: 'b', sourceRefs: ['note:n'], department: true,
    }))
    expect(main(['propose', '--root', root, '--input', input])).toBe(0)
    expect(main(['inbox', 'approve', 'PRO-000001', '--root', root])).toBe(0)
    const file = join(root, 'knowledge', 'department', 'knowledge', 'KNO-000001.md')
    expect(readFileSync(file, 'utf8')).toContain('scope:\n  level: global')
  })
})
