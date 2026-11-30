import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initHub } from '../src/core/hub.js'
import { upsertRemote, listMaskedRemotes, revealRemote, setActiveRemote, saveAutoSync, deleteRemote, readFederationRegistry } from '../src/core/federation-registry.js'

describe('federation remote registry', () => {
  it('stores credentials encrypted, masks list output, and reveals only on demand', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-reg-'))
    initHub(root)
    const saved = upsertRemote(root, { name: 'central', url: 'memhub-lizhiwu:/srv/memhub/central.git', role: 'central', group: 'team', account: 'lizhiwu', secret: 'sk-test-123456' })
    expect(saved.ok).toBe(true)
    const masked = listMaskedRemotes(root)[0]
    expect(masked.accountMasked).not.toBe('lizhiwu')
    expect(masked.secretMasked).not.toBe('sk-test-123456')
    expect(masked.hasSecret).toBe(true)
    const revealed = revealRemote(root, 'central')
    expect(revealed?.account).toBe('lizhiwu')
    expect(revealed?.secret).toBe('sk-test-123456')
    const raw = readFileSync(join(root, 'records', 'federation-secrets.json'), 'utf8')
    expect(raw).not.toContain('lizhiwu')
    expect(raw).not.toContain('sk-test-123456')
    expect(existsSync(join(root, 'records', '.federation.key'))).toBe(true)
  })
  it('sets active roles, auto sync and deletes credentials', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-reg2-'))
    initHub(root)
    upsertRemote(root, { name: 'p', url: 'memhub-lizhiwu:/srv/memhub/personal/lizhiwu.git', role: 'personal', group: 'personal', account: 'lizhiwu', secret: 'k' })
    expect(setActiveRemote(root, 'personal', 'p').ok).toBe(true)
    expect(saveAutoSync(root, { enabled: true, intervalSeconds: 60 }).enabled).toBe(true)
    expect(readFederationRegistry(root).active.personal).toBe('p')
    expect(deleteRemote(root, 'p')).toBe(true)
    expect(revealRemote(root, 'p')).toBeNull()
  })
  it('persists pushBackup on the auto-sync config (default off, admin opt-in)', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-reg3-'))
    initHub(root)
    expect(readFederationRegistry(root).autoSync.pushBackup).toBe(false)
    const saved = saveAutoSync(root, { enabled: true, intervalSeconds: 300, pushBackup: true })
    expect(saved.pushBackup).toBe(true)
    expect(readFederationRegistry(root).autoSync.pushBackup).toBe(true)
    const raw = readFileSync(join(root, 'records', 'federation.json'), 'utf8')
    expect(raw).toContain('"pushBackup": true')
  })
})
