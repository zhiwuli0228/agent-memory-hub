/**
 * Read-only snapshot of the three-tier federation (ADR-0034).
 *
 * This is intentionally pure filesystem inspection: the panel and CLI need to
 * tell a person which tiers they hold without shelling out to git or touching
 * the network. Remote URLs come from hub.yaml / .git/config when present.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readHubConfig } from './hub.js'
import { listEntries } from './store.js'

export interface FederationTierCounts {
  personal: number
  team: number
  department: number
  project: number
}

export interface FederationRemote {
  /** Remote name in git config (origin/central/backup/...). */
  name: string | null
  url: string | null
  scheme: 'ssh' | 'https' | 'file' | 'unknown' | null
  /** SSH/HTTPS account; for a bare alias this is resolved from ~/.ssh/config. */
  account: string | null
  accountSource: 'url' | 'ssh-config' | null
  host: string | null
  port: number | null
  path: string | null
  /** SSH Host alias when the URL used one. */
  alias: string | null
}

export interface FederationStatus {
  root: string
  counts: FederationTierCounts
  origin: string | null
  personalRemote: string | null
  /** Central/shared repo (remote "central" if present, else "origin"). */
  central: FederationRemote
  personal: FederationRemote
  /** Optional HTTP management/view URL for the Tencent central repo. */
  centralWeb: string | null
  /** Distinct server(s) and accounts used by central/personal remotes. */
  servers: Array<{ host: string | null; port: number | null; accounts: string[] }>
  /** Every configured git remote, to make legacy GitHub backups explicit. */
  remotes: Array<{ name: string; url: string }>
  /** Non-central remotes (e.g. GitHub memory-hub-data legacy backup). */
  backupRemotes: Array<{ name: string; url: string }>
  /** True when a `.git` directory exists (sync initialized). */
  git: boolean
}

function emptyRemote(): FederationRemote {
  return { name: null, url: null, scheme: null, account: null, accountSource: null, host: null, port: null, path: null, alias: null }
}

function countMarkdown(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) total += countMarkdown(child)
    else if (entry.isFile() && entry.name.endsWith('.md')) total += 1
  }
  return total
}

/** Parse all `[remote "name"]` url entries without spawning git. */
function readRemotes(root: string): Array<{ name: string; url: string }> {
  const path = join(root, '.git', 'config')
  if (!existsSync(path)) return []
  try {
    const text = readFileSync(path, 'utf8')
    const out: Array<{ name: string; url: string }> = []
    const re = /\[remote "([^"]+)"\]([\s\S]*?)(?=\n\[|$)/g
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      const url = /^\s*url\s*=\s*(.+)$/m.exec(match[2] ?? '')?.[1]?.trim()
      if (url) out.push({ name: match[1] ?? '', url })
    }
    return out
  } catch {
    return []
  }
}

/** Read the matching Host block in ~/.ssh/config (simple, no Include). */
function sshAlias(alias: string): { user: string | null; host: string | null; port: number | null } {
  const path = join(homedir(), '.ssh', 'config')
  if (!existsSync(path)) return { user: null, host: null, port: null }
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    let matched = false
    let user: string | null = null
    let host: string | null = null
    let port: number | null = null
    for (const line of lines) {
      const clean = line.replace(/#.*$/, '').trim()
      if (clean === '') continue
      const [rawKey, ...rest] = clean.split(/\s+/)
      const key = (rawKey ?? '').toLowerCase()
      const value = rest.join(' ')
      if (key === 'host') {
        if (matched) break
        matched = value.split(/\s+/).includes(alias)
        continue
      }
      if (key === 'match') {
        if (matched) break
        continue
      }
      if (!matched) continue
      if (key === 'user') user = value
      else if (key === 'hostname') host = value
      else if (key === 'port' && /^\d+$/.test(value)) port = Number(value)
    }
    return { user, host, port }
  } catch {
    return { user: null, host: null, port: null }
  }
}

function remoteFrom(name: string | null, url: string | null): FederationRemote {
  const remote = emptyRemote()
  remote.name = name
  remote.url = url
  if (url === null || url === '') return remote
  const value = url.trim()

  // Windows drive or POSIX/local path: no remote account.
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || value.startsWith('\\\\')) {
    remote.scheme = 'file'
    remote.path = value
    return remote
  }

  const sshUrl = /^ssh:\/\/(?:([^@/]+)@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(value)
  if (sshUrl !== null) {
    remote.scheme = 'ssh'
    remote.account = sshUrl[1] ?? null
    remote.accountSource = remote.account ? 'url' : null
    remote.host = sshUrl[2] ?? null
    remote.port = sshUrl[3] ? Number(sshUrl[3]) : null
    remote.path = sshUrl[4] ?? null
    return remote
  }

  const https = /^https?:\/\/(?:([^@/]+)@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(value)
  if (https !== null) {
    remote.scheme = 'https'
    remote.account = https[1] ?? null
    remote.accountSource = remote.account ? 'url' : null
    remote.host = https[2] ?? null
    remote.port = https[3] ? Number(https[3]) : null
    remote.path = https[4] ?? null
    return remote
  }

  // scp-like: [user@]host:path (a bare alias is resolved via ~/.ssh/config).
  const scp = /^(?:([^@/:]+)@)?([^/:]+):(.+)$/.exec(value)
  if (scp !== null) {
    remote.scheme = 'ssh'
    remote.account = scp[1] ?? null
    remote.accountSource = remote.account ? 'url' : null
    remote.alias = scp[1] ? null : (scp[2] ?? null)
    remote.host = scp[2] ?? null
    remote.path = scp[3] ?? null
    if (remote.alias !== null) {
      const resolved = sshAlias(remote.alias)
      if (resolved.host) remote.host = resolved.host
      if (resolved.user) {
        remote.account = resolved.user
        remote.accountSource = 'ssh-config'
      }
      if (resolved.port) remote.port = resolved.port
    }
    return remote
  }

  remote.scheme = 'unknown'
  remote.path = value
  return remote
}

export function federationStatus(root: string): FederationStatus {
  const counts: FederationTierCounts = { personal: 0, team: 0, department: 0, project: 0 }
  counts.personal = countMarkdown(join(root, 'knowledge-private'))
  for (const entry of listEntries(root, { includeSoftRemoved: true })) {
    if (entry.frontmatter.scope.level === 'domain') counts.team += 1
    else if (entry.frontmatter.scope.level === 'global') counts.department += 1
    else if (entry.frontmatter.scope.level === 'project') counts.project += 1
  }
  const personalRemote = (() => {
    try {
      const value = readHubConfig(root)['personal-remote']
      return typeof value === 'string' && value !== '' ? value : null
    } catch {
      return null
    }
  })()
  const centralWeb = (() => {
    try {
      const value = readHubConfig(root)['central-web']
      return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null
    } catch {
      return null
    }
  })()
  const remotes = readRemotes(root)
  const centralName = remotes.find((r) => r.name === 'central')?.name ?? remotes.find((r) => r.name === 'origin')?.name ?? null
  const centralUrl = remotes.find((r) => r.name === centralName)?.url ?? null
  const central = remoteFrom(centralName, centralUrl)
  const personal = remoteFrom('personal', personalRemote)
  const backupRemotes = remotes.filter((r) => r.name !== centralName)
  const servers: Array<{ host: string | null; port: number | null; accounts: string[] }> = []
  for (const remote of [central, personal]) {
    if (remote.host === null && remote.account === null) continue
    const existing = servers.find((s) => s.host === remote.host && s.port === remote.port)
    if (existing) {
      if (remote.account && !existing.accounts.includes(remote.account)) existing.accounts.push(remote.account)
    } else {
      servers.push({ host: remote.host, port: remote.port, accounts: remote.account ? [remote.account] : [] })
    }
  }
  return {
    root,
    counts,
    origin: centralUrl,
    personalRemote,
    central,
    personal,
    centralWeb,
    servers,
    remotes,
    backupRemotes,
    git: existsSync(join(root, '.git')),
  }
}
