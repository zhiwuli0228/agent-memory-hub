#!/usr/bin/env node
/**
 * One-shot test-data layer classification (step 5).
 *
 * Existing corpus is atomic-first; this assigns:
 *   decision / playbooks -> L3 core
 *   process              -> L2 scenario
 *   everything else      -> L1 atomic
 *
 * It uses the normal commitKnowledge path (version bump + history + ledger),
 * so it is reversible through Git and auditable. Pending proposals untouched.
 *
 * Usage:
 *   node scripts/migrate-layers.mjs --root <hub>
 *   node scripts/migrate-layers.mjs --root <hub> --dry-run
 */
import { listEntries, commitKnowledge } from '../dist/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../dist/core/ledger.js'

const args = process.argv.slice(2)
const rootIndex = args.indexOf('--root')
const root = rootIndex >= 0 ? args[rootIndex + 1] : ''
const dryRun = args.includes('--dry-run')
if (!root) {
  console.error('usage: node scripts/migrate-layers.mjs --root <hub> [--dry-run]')
  process.exit(1)
}

const helpers = {
  readSequences,
  writeSequences,
  appendLedger: (r, record) => appendLedger(ledgerPath(r), record),
}

function classify(type) {
  if (type === 'decision' || type === 'playbooks') return ['L3', 'core']
  if (type === 'process') return ['L2', 'scenario']
  return ['L1', 'atomic']
}

const counts = { L1: 0, L2: 0, L3: 0, skipped: 0, failed: 0 }
for (const entry of listEntries(root, { includeSoftRemoved: false })) {
  const fm = entry.frontmatter
  if (fm.status !== 'accepted') continue
  const existing = fm.extra?.layer
  if (existing === 'L1' || existing === 'L2' || existing === 'L3') {
    counts[existing] += 1
    counts.skipped += 1
    continue
  }
  const [layer, role] = classify(fm.type)
  if (dryRun) {
    counts[layer] += 1
    continue
  }
  try {
    commitKnowledge(root, {
      id: fm.id,
      type: fm.type,
      title: fm.title,
      summary: fm.summary,
      scope: fm.scope,
      tags: fm.tags,
      body: entry.body,
      extra: { layer, layer_role: role },
      actor: 'migration',
    }, helpers)
    counts[layer] += 1
  } catch (error) {
    counts.failed += 1
    console.error(`${fm.id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(JSON.stringify({ root, dryRun, counts }, null, 2))
if (counts.failed > 0) process.exit(1)
