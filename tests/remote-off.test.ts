import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { readFederationRegistry, saveAutoSync, setActiveRemote, upsertRemote } from '../src/core/federation-registry.js'
import { readTencentConfig } from '../src/core/tencent-config.js'
import { runProcessAsync, syncOnceAsync } from '../src/core/federation-runner.js'

function hub(): string {
  const root = mkdtempSync(join(tmpdir(), 'amh-remote-off-'))
  initHub(root)
  return root
}

function hubWithGit(): string {
  const root = hub()
  const init = spawnSync('git', ['init', '-q', root], { encoding: 'utf8' })
  if (init.status !== 0) throw new Error(init.stderr)
  return root
}

/** A URL that is guaranteed not to be a git repository — fails without network. */
function missingRepoUrl(): string {
  const path = join(tmpdir(), 'missing-amh-repo-never-created').replace(/\\/g, '/')
  return `file:///${path.replace(/^\/+/, '')}`
}

describe('remote is opt-in by default (2026-12-01 incident regression)', () => {
  it('a fresh hub has no remote sync and no Tencent data plane enabled', () => {
    const root = hub()
    const registry = readFederationRegistry(root)
    expect(registry.autoSync.enabled).toBe(false)
    expect(registry.autoSync.pushBackup).toBe(false)
    expect(registry.remotes).toEqual([])
    expect(readTencentConfig(root).enabled).toBe(false)
  })

  it('syncOnceAsync with no remotes does no work and never throws', async () => {
    const root = hub()
    const started = Date.now()
    const result = await syncOnceAsync(root)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(result).toEqual({ ok: true, central: null, personal: null, backup: null })
  })

  it('a dead remote resolves ok:false instead of throwing or blocking the thread', async () => {
    const root = hubWithGit()
    const remote = upsertRemote(root, { name: 'central-dead', url: missingRepoUrl(), role: 'central', group: 'team' })
    expect(remote.ok).toBe(true)
    expect(remote.remote?.id).toBeTruthy()
    setActiveRemote(root, 'central', remote.remote!.id)
    saveAutoSync(root, { enabled: true, intervalSeconds: 30, pushBackup: false })
    const started = Date.now()
    const result = await syncOnceAsync(root, { timeoutMs: 2000 })
    expect(result.ok).toBe(false)
    expect(result.central?.ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(15000)
  })

  it('runProcessAsync kills a hung child at the timeout', async () => {
    const started = Date.now()
    const result = await runProcessAsync('node', ['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 300 })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('timeout after 300ms')
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('the panel HTTP layer uses the async variant and gates on autoSync.enabled', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/transport/http.ts', import.meta.url)), 'utf8')
    expect(source).toContain('syncOnceAsync')
    // The blocking spawnSync variant must not be reachable from the host timer or request path.
    expect(source).not.toMatch(/\bsyncOnce\s*\(/)
    expect(source).toMatch(/registry\.autoSync\.enabled/)
  })
})
