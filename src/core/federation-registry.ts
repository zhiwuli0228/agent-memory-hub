/**
 * Centralized remote-repository registry (local, encrypted credentials).
 *
 * The registry is deliberately local: remote URLs, groups and account/key
 * references are configuration, while the actual secrets live encrypted in
 * records/federation-secrets.json. APIs return masked values; a separate
 * reveal endpoint is used by the panel's explicit "copy" action.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'

export type RemoteRole = 'central' | 'personal' | 'backup'

export interface FederationGroup { id: string; name: string }

export interface FederationRemoteRecord {
  id: string
  name: string
  url: string
  role: RemoteRole
  group: string
  /** SSH private-key path (not the key material); optional. */
  sshKeyPath?: string
  createdAt: string
  updatedAt: string
}

export interface FederationAutoSync {
  enabled: boolean
  intervalSeconds: number
  direction: 'pull'
  /** Also push master to the role=backup remote after each pull (GitHub backup, admin-pushed). */
  pushBackup: boolean
}

export interface FederationRegistry {
  version: 1
  groups: FederationGroup[]
  remotes: FederationRemoteRecord[]
  active: { central: string | null; personal: string | null }
  autoSync: FederationAutoSync
}

export interface MaskedRemote extends FederationRemoteRecord {
  accountMasked: string
  secretMasked: string
  hasAccount: boolean
  hasSecret: boolean
}

interface SecretEntry { account?: string; secret?: string }

const DEFAULT_GROUPS: FederationGroup[] = [
  { id: 'personal', name: '个人' },
  { id: 'team', name: '团队' },
  { id: 'department', name: '部门' },
  { id: 'backup', name: '备份' },
]

function registryPath(root: string): string { return join(root, 'records', 'federation.json') }
function secretsPath(root: string): string { return join(root, 'records', 'federation-secrets.json') }
function keyPath(root: string): string { return join(root, 'records', '.federation.key') }

function ensureRecords(root: string): void {
  const dir = join(root, 'records')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function key(root: string): Buffer {
  ensureRecords(root)
  const path = keyPath(root)
  if (!existsSync(path)) {
    const value = randomBytes(32)
    atomicWrite(path, value.toString('base64') + '\n')
    try { chmodSync(path, 0o600) } catch { /* Windows best-effort */ }
    return value
  }
  return Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
}

function encrypt(root: string, value: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(root), iv)
  const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString('base64')).join('.')
}

/** Shared by other record stores (e.g. Tencent user keys) that reuse the same hub key. */
export function encryptSecret(root: string, value: string): string {
  return encrypt(root, value)
}

/** Shared by other record stores (e.g. Tencent user keys) that reuse the same hub key. */
export function decryptSecret(root: string, value: string): string {
  return decrypt(root, value)
}

function decrypt(root: string, value: string): string {
  const [ivRaw, tagRaw, dataRaw] = value.split('.')
  if (!ivRaw || !tagRaw || !dataRaw) return ''
  const decipher = createDecipheriv('aes-256-gcm', key(root), Buffer.from(ivRaw, 'base64'))
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(dataRaw, 'base64')), decipher.final()]).toString('utf8')
}

function readSecrets(root: string): Record<string, SecretEntry> {
  const path = secretsPath(root)
  if (!existsSync(path)) return {}
  try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, SecretEntry> } catch { return {} }
}

function writeSecrets(root: string, value: Record<string, SecretEntry>): void {
  atomicWrite(secretsPath(root), JSON.stringify(value, null, 2) + '\n')
}

export function readFederationRegistry(root: string): FederationRegistry {
  const path = registryPath(root)
  if (!existsSync(path)) return defaultRegistry()
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<FederationRegistry>
    return {
      version: 1,
      groups: Array.isArray(raw.groups) && raw.groups.length > 0 ? raw.groups : DEFAULT_GROUPS,
      remotes: Array.isArray(raw.remotes) ? raw.remotes : [],
      active: { central: raw.active?.central ?? null, personal: raw.active?.personal ?? null },
      autoSync: {
        enabled: raw.autoSync?.enabled === true,
        intervalSeconds: Math.max(30, Math.min(86400, Number(raw.autoSync?.intervalSeconds) || 300)),
        direction: 'pull',
        pushBackup: raw.autoSync?.pushBackup === true,
      },
    }
  } catch {
    return defaultRegistry()
  }
}

function defaultRegistry(): FederationRegistry {
  return {
    version: 1,
    groups: DEFAULT_GROUPS,
    remotes: [],
    active: { central: null, personal: null },
    autoSync: { enabled: false, intervalSeconds: 300, direction: 'pull', pushBackup: false },
  }
}

function writeRegistry(root: string, value: FederationRegistry): void {
  ensureRecords(root)
  atomicWrite(registryPath(root), JSON.stringify(value, null, 2) + '\n')
}

function mask(value: string): string {
  if (value === '') return ''
  if (value.length <= 4) return '••••'
  return value.slice(0, 2) + '••••' + value.slice(-2)
}

function maskSecret(value: string): string {
  if (value === '') return ''
  return value.length <= 4 ? '••••' : '••••••' + value.slice(-4)
}

export function listMaskedRemotes(root: string): MaskedRemote[] {
  const registry = readFederationRegistry(root)
  const secrets = readSecrets(root)
  return registry.remotes.map((remote) => {
    const entry = secrets[remote.id]
    let account = ''
    let secret = ''
    try {
      if (entry?.account) account = decrypt(root, entry.account)
      if (entry?.secret) secret = decrypt(root, entry.secret)
    } catch { /* corrupted secret: show as absent, never crash the panel */ }
    return {
      ...remote,
      accountMasked: mask(account),
      secretMasked: maskSecret(secret),
      hasAccount: account !== '',
      hasSecret: secret !== '',
    }
  })
}

/** Explicit copy action: returns plaintext over the local loopback API. */
export function revealRemote(root: string, id: string): { account: string; secret: string; sshKeyPath: string } | null {
  const remote = readFederationRegistry(root).remotes.find((r) => r.id === id)
  if (!remote) return null
  const entry = readSecrets(root)[id]
  return {
    account: entry?.account ? decrypt(root, entry.account) : '',
    secret: entry?.secret ? decrypt(root, entry.secret) : '',
    sshKeyPath: remote.sshKeyPath ?? '',
  }
}

function validateUrl(url: string): string | null {
  if (url.trim() === '') return '仓库地址不能为空'
  if (/\s/.test(url)) return '仓库地址不能包含空白'
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/@]+:[^/@]+@/i.test(url)) return '仓库地址不能包含密码，请把凭据保存到账号/Key'
  return null
}

function slug(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'remote-' + Date.now()
}

export interface UpsertRemoteInput {
  id?: string
  name: string
  url: string
  role: RemoteRole
  group: string
  account?: string
  secret?: string
  sshKeyPath?: string
}

export function upsertRemote(root: string, input: UpsertRemoteInput): { ok: boolean; error?: string; remote?: FederationRemoteRecord } {
  const error = validateUrl(input.url)
  if (error) return { ok: false, error }
  if (!['central', 'personal', 'backup'].includes(input.role)) return { ok: false, error: 'invalid role' }
  const registry = readFederationRegistry(root)
  const id = input.id?.trim() || slug(input.name)
  const now = new Date().toISOString()
  const previous = registry.remotes.find((r) => r.id === id)
  const remote: FederationRemoteRecord = {
    id,
    name: input.name.trim() || id,
    url: input.url.trim(),
    role: input.role,
    group: input.group || (input.role === 'personal' ? 'personal' : 'team'),
    ...(input.sshKeyPath !== undefined && input.sshKeyPath !== '' ? { sshKeyPath: input.sshKeyPath.trim() } : previous?.sshKeyPath ? { sshKeyPath: previous.sshKeyPath } : {}),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
  registry.remotes = [...registry.remotes.filter((r) => r.id !== id), remote]
  if (!registry.groups.some((g) => g.id === remote.group)) registry.groups.push({ id: remote.group, name: remote.group })
  writeRegistry(root, registry)

  if (input.account !== undefined || input.secret !== undefined) {
    const secrets = readSecrets(root)
    const prev = secrets[id] ?? {}
    secrets[id] = {
      ...(input.account !== undefined && input.account !== '' ? { account: encrypt(root, input.account) } : prev.account ? { account: prev.account } : {}),
      ...(input.secret !== undefined && input.secret !== '' ? { secret: encrypt(root, input.secret) } : prev.secret ? { secret: prev.secret } : {}),
    }
    writeSecrets(root, secrets)
  }
  return { ok: true, remote }
}

export function deleteRemote(root: string, id: string): boolean {
  const registry = readFederationRegistry(root)
  if (!registry.remotes.some((r) => r.id === id)) return false
  registry.remotes = registry.remotes.filter((r) => r.id !== id)
  if (registry.active.central === id) registry.active.central = null
  if (registry.active.personal === id) registry.active.personal = null
  writeRegistry(root, registry)
  const secrets = readSecrets(root)
  delete secrets[id]
  writeSecrets(root, secrets)
  return true
}

export function setActiveRemote(root: string, role: 'central' | 'personal', id: string): { ok: boolean; error?: string } {
  const registry = readFederationRegistry(root)
  const remote = registry.remotes.find((r) => r.id === id)
  if (!remote) return { ok: false, error: 'remote not found' }
  if (remote.role !== role && remote.role !== 'backup') return { ok: false, error: `remote ${id} is ${remote.role}, not ${role}` }
  registry.active[role] = id
  writeRegistry(root, registry)
  return { ok: true }
}

export function saveAutoSync(root: string, input: Partial<FederationAutoSync>): FederationAutoSync {
  const registry = readFederationRegistry(root)
  registry.autoSync = {
    enabled: input.enabled === true,
    intervalSeconds: Math.max(30, Math.min(86400, Number(input.intervalSeconds) || registry.autoSync.intervalSeconds)),
    direction: 'pull',
    pushBackup: input.pushBackup === true,
  }
  writeRegistry(root, registry)
  return registry.autoSync
}

export function addGroup(root: string, id: string, name: string): FederationGroup[] {
  const registry = readFederationRegistry(root)
  const clean = slug(id)
  if (!registry.groups.some((g) => g.id === clean)) registry.groups.push({ id: clean, name: name.trim() || clean })
  writeRegistry(root, registry)
  return registry.groups
}
