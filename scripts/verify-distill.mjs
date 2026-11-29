#!/usr/bin/env node
/**
 * Real-process verification of the scheduled-distillation surface (ADR-0031):
 * start a hub + HTTP server on an ephemeral port, then exercise the exact
 * endpoints the panel and the skill use. This is the check that would have
 * caught the "staged run stays in-flight forever" and "finish never advances
 * the watermark" bugs; it needs no DSH host and no network.
 *
 *   node scripts/verify-distill.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendLedger,
  commitKnowledge,
  createApiState,
  createProposal,
  getEntry,
  initHub,
  ledgerPath,
  readDistillConfig,
  readExtractState,
  readSequences,
  startServer,
  serverUrl,
  writeDistillConfig,
  writeSequences,
} from '../dist/index.js'

const root = mkdtempSync(join(tmpdir(), 'amh-verify-distill-'))
const checks = []
const check = (name, fn) => {
  try {
    fn()
    checks.push({ name, ok: true })
  } catch (error) {
    checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

async function main() {
  initHub(root)
  writeDistillConfig(root, {
    enabled: true,
    schedule: { mode: 'daily', at: '09:00', timezone: 'Asia/Shanghai' },
    model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    scope: { destination: 'domain', domainId: 'team-a', types: ['decision'], includeTags: ['api'], excludeTags: ['secret'] },
    thresholds: { duplicateSimilarity: 0.8, mergeSimilarity: 0.4, agingDays: 30, minEvidenceRefs: 2, minEvents: 2, queuePressure: 40 },
    batch: { maxCandidates: 7, shardEvents: 200 },
  })
  appendLedger(ledgerPath(root), { ts: new Date().toISOString(), action: 'propose', id: 'PRO-000001' })

  const state = createApiState(root)
  const server = startServer(state, { port: 0, host: '127.0.0.1' })
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const base = serverUrl(server).replace(/\/$/, '')

  try {
    const html = await (await fetch(`${base}/`)).text()
    check('panel serves the distill tab', () => {
      assert.match(html, /整理预检/)
      assert.match(html, /模型（蒸馏会话）/)
      assert.match(html, /蒸馏审核/)
    })
    check('panel script compiles (no blank console)', () => {
      const match = html.match(/<script>\n'use strict';[\s\S]*?<\/script>/)
      assert.ok(match, 'inline script not found')
      const code = match[0].replace(/^<script>\n/, '').replace(/<\/script>$/, '')
      // Compile only: DOM references are not executed.
      new Function(code)
    })

    const status = await (await fetch(`${base}/api/distill`)).json()
    check('GET /api/distill returns config + capabilities slot', () => {
      assert.equal(status.config.model.provider, 'deepseek-account')
      assert.equal(status.config.scope.destination, 'domain')
      assert.equal(status.config.thresholds.duplicateSimilarity, 0.8)
      assert.equal(status.config.batch.maxCandidates, 7)
      assert.ok('capabilities' in status)
    })

    const curate = await (await fetch(`${base}/api/distill/curate`)).json()
    check('GET /api/distill/curate uses configured thresholds', () => {
      assert.equal(curate.thresholds.duplicateSimilarity, 0.8)
      assert.equal(curate.thresholds.agingDays, 30)
      assert.ok(typeof curate.counts.duplicates === 'number')
    })

    const start = await (await fetch(`${base}/api/distill/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', runId: 'RUN-VERIFY-1', trigger: 'manual' }),
    })).json()
    check('run start records the configured model', () => {
      assert.equal(start.run.model, 'deepseek-account/deepseek-flash')
      assert.equal(start.run.status, 'extracting')
    })

    const finish = await (await fetch(`${base}/api/distill/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'finish', runId: 'RUN-VERIFY-1', counts: { candidates: 3, proposed: 2 } }),
    })).json()
    check('finish stages the run and advances the extraction watermark', () => {
      assert.equal(finish.run.status, 'staged')
      assert.equal(finish.watermarkAfter, start.run.window.to)
      assert.equal(readExtractState(root).lastExtractedAt, start.run.window.to)
    })

    const after = await (await fetch(`${base}/api/distill`)).json()
    check('a staged batch is finished, so the daily schedule is not due again', () => {
      assert.equal(after.due, false)
      assert.ok(after.reasons.join(' ').includes('本轮已完成') || after.reasons.join(' ').includes('安静窗口'))
    })

    check('config file is the same data the panel saved', () => {
      const stored = readDistillConfig(root)
      assert.equal(stored.thresholds.minEvidenceRefs, 2)
      assert.equal(stored.scope.types.join(','), 'decision')
    })

    // Provenance / retirement / rollback: the review card must resolve the
    // L1 sources, approval must retire them, rollback must restore them.
    const helpers = {
      readSequences,
      writeSequences,
      appendLedger: (r, record) => appendLedger(ledgerPath(r), record),
    }
    const source = commitKnowledge(root, {
      type: 'knowledge',
      title: '验证来源 L1',
      summary: '被蒸馏的来源',
      scope: { level: 'project', workspaceId: 'verify' },
      tags: ['verify'],
      body: 'L1 正文',
      sourceRefs: ['note: verify source'],
      actor: 'human',
    }, helpers).id
    const proposal = createProposal(root, {
      type: 'knowledge',
      title: '验证蒸馏 L2',
      summary: '把 L1 蒸馏为 L2',
      scope: { level: 'project', workspaceId: 'verify' },
      tags: ['distill'],
      body: 'L2 正文',
      sourceRefs: ['note: verify derived'],
      distilledFrom: [source],
      origin: 'distill',
      originId: 'RUN-VERIFY-RETIRE',
    }, helpers)
    const queue = await (await fetch(`${base}/api/distill/queue`)).json()
    const item = queue.batches.flatMap((b) => b.items).find((i) => i.id === proposal.id)
    check('queue resolves distilledFrom into source rows', () => {
      assert.equal(item.derivedFrom[0].id, source)
      assert.equal(item.derivedFrom[0].status, 'accepted')
    })
    const approved = await (await fetch(`${base}/api/inbox/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [proposal.id], retireSources: true }),
    })).json()
    const row = approved.results[0]
    check('approval retires the source with a ledger link', () => {
      assert.ok(row.retiredSources.includes(source))
      assert.equal(getEntry(root, source).frontmatter.status, 'deprecated')
    })
    const rolled = await (await fetch(`${base}/api/distill/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ derivedId: row.knowledgeId }),
    })).json()
    check('rollback restores the retired source', () => {
      assert.ok(rolled.restored.includes(source))
      assert.equal(getEntry(root, source).frontmatter.status, 'accepted')
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }

  const failed = checks.filter((c) => !c.ok)
  console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2))
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
