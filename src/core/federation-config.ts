/**
 * Manual federation remote configuration (local, no network).
 *
 * The panel is not a viewer-only dashboard: a member must be able to point the
 * central and personal remotes at their own server without editing git config
 * or hub.yaml by hand. This module updates both places atomically and
 * initializes the second git dir when a personal URL is set for the first time.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { federationStatus, type FederationStatus } from './federation.js'

export interface FederationConfigInput {
  centralUrl?: string
  personalUrl?: string
  centralWeb?: string
}

export interface FederationConfigResult {
  ok: boolean
  error?: string
  centralUrl?: string | null
  personalUrl?: string | null
  centralWeb?: string | null
  initializedPersonal?: boolean
  renamedBackup?: string | null
  federation?: FederationStatus
}

interface GitResult { ok: boolean; output: string }

function git(root: string, args: string[]): GitResult {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 15000 })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function personalGit(root: string, args: string[]): GitResult {
  const result = spawnSync('git', ['--git-dir', join(root, '.git-personal'), '--work-tree', root, ...args], { encoding: 'utf8', timeout: 15000 })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

/** Reject values that cannot be a git remote (or that embed a password). */
function validateUrl(value: string, label: string): string | null {
  const url = value.trim()
  if (url === '') return `${label}不能为空`
  if (/\s/.test(url)) return `${label}不能包含空白`
  if (url.length > 2048) return `${label}过长`
  if (url.includes('\0')) return `${label}包含非法字符`
  // Never store a password in a remote URL; SSH keys / credential helpers only.
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/@]+:[^/@]+@/i.test(url)) return `${label}不能包含密码，请用 SSH key 或凭据助手`
  return null
}

function ensureMainRepo(root: string): GitResult {
  if (!existsSync(join(root, '.git'))) {
    const init = git(root, ['init'])
    if (!init.ok) return init
  }
  if (!git(root, ['config', 'user.email']).ok) git(root, ['config', 'user.email', 'memhub-config@local'])
  if (!git(root, ['config', 'user.name']).ok) git(root, ['config', 'user.name', 'memhub-config'])
  return { ok: true, output: '' }
}

function setRemote(root: string, name: string, url: string): GitResult {
  const current = git(root, ['remote', 'get-url', name])
  return current.ok ? git(root, ['remote', 'set-url', name, url]) : git(root, ['remote', 'add', name, url])
}

/** Keep the main git repo from committing the personal mirror. */
function ensurePersonalIgnored(root: string): void {
  const path = join(root, '.gitignore')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (!/^\.git-personal\/$/m.test(text)) {
    atomicWrite(path, `${text.trimEnd()}${text.trimEnd() === '' ? '' : '\n'}.git-personal/\n`)
  }
  if (git(root, ['ls-files', '.git-personal']).ok) git(root, ['rm', '-r', '--cached', '.git-personal'])
}

/** The personal mirror is private-only; shared knowledge follows the central repo. */
function ensurePersonalExcludes(root: string): void {
  const dir = join(root, '.git-personal')
  mkdirSync(join(dir, 'info'), { recursive: true })
  writeFileSync(join(dir, 'info', 'exclude'), ['knowledge/', 'records/', 'index/', 'pending/', 'history/', 'journal/', 'hub.yaml', 'MEMORY-HUB.md', '.git', '.git-personal', '.gitignore', '.DS_Store', 'Thumbs.db', ''].join('\n'))
}

function setPersonalRemote(root: string, url: string): { ok: boolean; error?: string; initialized: boolean } {
  const dir = join(root, '.git-personal')
  let initialized = false
  if (!existsSync(dir)) {
    const init = personalGit(root, ['init', '-b', 'personal'])
    if (!init.ok) return { ok: false, error: init.output, initialized: false }
    initialized = true
  }
  ensurePersonalExcludes(root)
  if (!personalGit(root, ['config', 'user.email']).ok) personalGit(root, ['config', 'user.email', 'memhub-personal@local'])
  if (!personalGit(root, ['config', 'user.name']).ok) personalGit(root, ['config', 'user.name', 'memhub-personal'])
  const current = personalGit(root, ['remote', 'get-url', 'personal'])
  const remote = current.ok ? personalGit(root, ['remote', 'set-url', 'personal', url]) : personalGit(root, ['remote', 'add', 'personal', url])
  if (!remote.ok) return { ok: false, error: remote.output, initialized }
  return { ok: true, initialized }
}

function writePersonalRemote(root: string, url: string): void {
  const path = join(root, 'hub.yaml')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const cleaned = text.replace(/^personal-remote:.*\n?/m, '').trimEnd()
  atomicWrite(path, `${cleaned}${cleaned === '' ? '' : '\n'}personal-remote: ${url}\n`)
}

function writeCentralWeb(root: string, url: string): void {
  const path = join(root, 'hub.yaml')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const cleaned = text.replace(/^central-web:.*\n?/m, '').trimEnd()
  atomicWrite(path, `${cleaned}${cleaned === '' ? '' : '\n'}central-web: ${url}\n`)
}

export function configureFederation(root: string, input: FederationConfigInput): FederationConfigResult {
  const centralRaw = typeof input.centralUrl === 'string' ? input.centralUrl.trim() : undefined
  const personalRaw = typeof input.personalUrl === 'string' ? input.personalUrl.trim() : undefined
  const webRaw = typeof input.centralWeb === 'string' ? input.centralWeb.trim() : undefined
  if (centralRaw === undefined && personalRaw === undefined && webRaw === undefined) return { ok: false, error: '没有要保存的地址' }
  if (centralRaw !== undefined) {
    const error = validateUrl(centralRaw, '中心仓地址')
    if (error) return { ok: false, error }
  }
  if (personalRaw !== undefined) {
    const error = validateUrl(personalRaw, '个人仓地址')
    if (error) return { ok: false, error }
    if (centralRaw !== undefined && centralRaw === personalRaw) return { ok: false, error: '中心仓和个人仓不能是同一个地址' }
  }
  if (webRaw !== undefined && (webRaw === '' || !/^https?:\/\//i.test(webRaw))) {
    return { ok: false, error: '中心仓 Web 管理链接必须是 http(s) URL' }
  }

  let renamedBackup: string | null = null
  let initializedPersonal = false
  try {
    if (centralRaw !== undefined) {
      const main = ensureMainRepo(root)
      if (!main.ok) return { ok: false, error: main.output }
      // A legacy GitHub origin is a backup, not the federation central. Keep it
      // under a separate name instead of silently overwriting its URL.
      const origin = git(root, ['remote', 'get-url', 'origin'])
      if (origin.ok && /github\.com/i.test(origin.output) && !git(root, ['remote', 'get-url', 'backup']).ok) {
        const rename = git(root, ['remote', 'rename', 'origin', 'backup'])
        if (rename.ok) renamedBackup = 'backup'
      }
      const set = setRemote(root, 'origin', centralRaw)
      if (!set.ok) return { ok: false, error: set.output }
    }
    if (personalRaw !== undefined) {
      const personal = setPersonalRemote(root, personalRaw)
      if (!personal.ok) return { ok: false, error: personal.error ?? '个人仓配置失败' }
      initializedPersonal = personal.initialized
      writePersonalRemote(root, personalRaw)
      ensurePersonalIgnored(root)
    }
    if (webRaw !== undefined) writeCentralWeb(root, webRaw)
    return {
      ok: true,
      centralUrl: centralRaw ?? null,
      personalUrl: personalRaw ?? null,
      centralWeb: webRaw ?? null,
      initializedPersonal,
      renamedBackup,
      federation: federationStatus(root),
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
