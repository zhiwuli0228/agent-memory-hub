import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseKnowledgeFrontmatter } from './frontmatter.js'
import { isMemoryLayer, isMemoryRole, memoryLayer } from './layers.js'

/**
 * Extraction validation (ADR-0011): contract checks over knowledge/ and
 * pending/ so a proposal is proven mergeable before it is committed and
 * pushed. Pure file checks — no git, no host dependencies.
 */

export interface ValidationIssue {
  file: string
  message: string
}

export interface ValidationReport {
  ok: boolean
  checked: { knowledge: number; pending: number }
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
}

function mdFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const walk = (d: string): void => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name)
      if (f.isDirectory()) walk(p)
      else if (f.name.endsWith('.md')) out.push(p)
    }
  }
  walk(dir)
  return out
}

export function validateHub(root: string): ValidationReport {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const ids = new Map<string, string>()
  const titles = new Map<string, string>()

  // Normalize separators: on Windows, backslashes would break the path
  // filters below. history/ holds version snapshots (not live entries —
  // they legitimately repeat ids); pending/archive/ holds processed
  // proposals from predecessor hubs (not the live approval queue).
  const allMd = mdFiles(root).map((p) => p.replace(/\\/g, '/'))
  const knowledgeFiles = allMd.filter((p) => p.includes('/knowledge/') && !p.includes('/history/'))
  const parsed: Array<{ rel: string; fm: ReturnType<typeof parseKnowledgeFrontmatter> }> = []
  for (const path of knowledgeFiles) {
    const rel = path.slice(root.replace(/\\/g, '/').length + 1)
    let fm: ReturnType<typeof parseKnowledgeFrontmatter>
    try {
      fm = parseKnowledgeFrontmatter(readFileSync(path, 'utf8'))
    } catch (error) {
      errors.push({ file: rel, message: error instanceof Error ? error.message : String(error) })
      continue
    }
    parsed.push({ rel, fm })
    const idOwner = ids.get(fm.id)
    if (idOwner !== undefined && idOwner !== rel) {
      errors.push({ file: rel, message: `duplicate id ${fm.id} (also in ${idOwner})` })
    } else {
      ids.set(fm.id, rel)
    }
    const titleOwner = titles.get(fm.title)
    if (titleOwner !== undefined && titleOwner !== fm.id) {
      warnings.push({ file: rel, message: `title conflicts with ${titleOwner}: "${fm.title}"` })
    } else {
      titles.set(fm.title, fm.id)
    }
    if (fm.status === 'superseded' && typeof fm.extra['supersedes'] !== 'string') {
      warnings.push({ file: rel, message: 'status superseded but no supersedes reference recorded' })
    }
  }

  const pendingFiles = allMd.filter((p) => p.includes('/pending/') && !p.includes('/pending/archive/'))
  for (const path of pendingFiles) {
    const rel = path.slice(root.replace(/\\/g, '/').length + 1)
    let fm: ReturnType<typeof parseKnowledgeFrontmatter>
    try {
      fm = parseKnowledgeFrontmatter(readFileSync(path, 'utf8'), { context: 'proposal' })
    } catch (error) {
      errors.push({ file: rel, message: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (ids.has(fm.id)) errors.push({ file: rel, message: `proposal id ${fm.id} collides with an accepted entry` })
    const titleOwner = titles.get(fm.title)
    if (titleOwner !== undefined) {
      // createProposal already refuses this at write time; a stale pending file may still trip it.
      warnings.push({ file: rel, message: `title identical to accepted ${titleOwner} — commit will conflict` })
    }
    const raw = fm.extra['supersedes']
    // Legacy empty-array literals (`supersedes: []`) are "no target", not an id.
    if (typeof raw === 'string' && raw !== '' && raw !== '[]') {
      for (const target of raw.split(/\s+/)) {
        if (target !== '' && !ids.has(target)) {
          errors.push({ file: rel, message: `supersedes target ${target} not found in knowledge/` })
        }
      }
    }
  }

  // Layer standard (docs/05-domain/layer-standard.md): after all ids are
  // known, check that layer/role are consistent and that scenario_*/core_*
  // fields live on the layer that owns them. Hard mismatches are errors;
  // incompleteness (L2 without refs, L3 without derived_from) is a warning
  // so legacy-migrated corpora still validate while the gap stays visible.
  const roleFor: Record<string, string> = { L1: 'atomic', L2: 'scenario', L3: 'core' }
  const asRefList = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map(String).flatMap((s) => s.split(/\s+/)).filter(Boolean)
    return String(v ?? '').split(/\s+/).filter(Boolean)
  }
  const nonEmpty = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.length > 0 && v.some((x) => String(x).trim() !== '')
    return String(v ?? '').trim() !== ''
  }
  for (const { rel, fm } of parsed) {
    const extra = fm.extra
    const rawLayer = extra['layer']
    const rawRole = extra['layer_role']
    if (rawLayer !== undefined && rawLayer !== '' && !isMemoryLayer(rawLayer)) {
      errors.push({ file: rel, message: `unknown layer ${JSON.stringify(rawLayer)} — expected L1/L2/L3` })
    }
    if (rawRole !== undefined && rawRole !== '' && !isMemoryRole(rawRole)) {
      errors.push({ file: rel, message: `unknown layer_role ${JSON.stringify(rawRole)} — expected atomic/scenario/core` })
    }
    const layer = memoryLayer(fm)
    const expectedRole = roleFor[layer]
    if (rawRole !== undefined && rawRole !== '' && isMemoryRole(rawRole) && rawRole !== expectedRole) {
      errors.push({ file: rel, message: `layer_role ${JSON.stringify(rawRole)} does not match layer ${layer} (expected ${expectedRole})` })
    }
    const hasScenario = ['scenario_trigger', 'scenario_context', 'scenario_outcome', 'scenario_refs'].some((k) => nonEmpty(extra[k]))
    const hasCore = ['core_principle', 'core_applies_to', 'derived_from'].some((k) => nonEmpty(extra[k]))
    if (layer !== 'L2' && hasScenario) {
      errors.push({ file: rel, message: `scenario_* fields present on ${layer} — scenario fields belong on L2` })
    }
    if (layer !== 'L3' && hasCore) {
      errors.push({ file: rel, message: `core_*/derived_from fields present on ${layer} — core fields belong on L3` })
    }
    for (const ref of asRefList(extra['scenario_refs'])) {
      if (!ids.has(ref)) errors.push({ file: rel, message: `scenario_refs target ${ref} not found in knowledge/` })
    }
    for (const ref of asRefList(extra['derived_from'])) {
      if (!ids.has(ref)) errors.push({ file: rel, message: `derived_from target ${ref} not found in knowledge/` })
    }
    if (layer === 'L2') {
      if (asRefList(extra['scenario_refs']).length === 0) {
        warnings.push({ file: rel, message: 'L2 scenario has no scenario_refs — link the L1 atomics it aggregates' })
      }
      if (!nonEmpty(extra['scenario_trigger']) || !nonEmpty(extra['scenario_context']) || !nonEmpty(extra['scenario_outcome'])) {
        warnings.push({ file: rel, message: 'L2 scenario is missing scenario_trigger/context/outcome' })
      }
    }
    if (layer === 'L3') {
      if (asRefList(extra['derived_from']).length === 0) {
        warnings.push({ file: rel, message: 'L3 core has no derived_from — record the L2 evidence it was promoted from' })
      }
      if (!nonEmpty(extra['core_principle'])) {
        warnings.push({ file: rel, message: 'L3 core is missing core_principle' })
      }
    }
  }

  return {
    ok: errors.length === 0,
    checked: { knowledge: knowledgeFiles.length, pending: pendingFiles.length },
    errors,
    warnings,
  }
}
