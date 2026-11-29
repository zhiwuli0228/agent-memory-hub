/**
 * Read-only snapshot of the three-tier federation (ADR-0034).
 *
 * This is intentionally pure filesystem inspection: the panel and CLI need to
 * tell a person which tiers they hold without shelling out to git or touching
 * the network. Remote URLs come from hub.yaml / .git/config when present.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readHubConfig } from './hub.js'
import { listEntries } from './store.js'

export interface FederationTierCounts {
  personal: number
  team: number
  department: number
  project: number
}

export interface FederationStatus {
  root: string
  counts: FederationTierCounts
  origin: string | null
  personalRemote: string | null
  /** True when a `.git` directory exists (sync initialized). */
  git: boolean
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

/** Parse the first `url = ...` under `[remote "origin"]` without spawning git. */
function originFromGitConfig(root: string): string | null {
  const path = join(root, '.git', 'config')
  if (!existsSync(path)) return null
  try {
    const text = readFileSync(path, 'utf8')
    const section = /\[remote "origin"\]([\s\S]*?)(?=\n\[|$)/.exec(text)
    if (section === null) return null
    const url = /^\s*url\s*=\s*(.+)$/m.exec(section[1] ?? '')
    return url?.[1]?.trim() ?? null
  } catch {
    return null
  }
}

export function federationStatus(root: string): FederationStatus {
  const counts: FederationTierCounts = { personal: countMarkdown(join(root, 'knowledge-private')), team: 0, department: 0, project: 0 }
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
  return {
    root,
    counts,
    origin: originFromGitConfig(root),
    personalRemote,
    git: existsSync(join(root, '.git')),
  }
}
