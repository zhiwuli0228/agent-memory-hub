import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { parseKnowledgeFrontmatter } from '../src/core/frontmatter.js'
import { renderKnowledgeMarkdown } from '../src/core/store.js'
import { memoryLayer, memoryRole, layerLabel } from '../src/core/layers.js'
import { commitKnowledge } from '../src/core/store.js'
import { createApiState, handleApi } from '../src/transport/server.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'

function fm(raw: string) { return parseKnowledgeFrontmatter(`---\n${raw}\n---\n\nbody`) }
const base = `id: KNO-000001
version: 1
type: knowledge
status: accepted
title: t
summary: s
scope:
  level: global
tags: []`

describe('memory layers', () => {
  it('defaults legacy entries to L1 atomic', () => {
    const f = fm(base)
    expect(memoryLayer(f)).toBe('L1')
    expect(memoryRole(f)).toBe('atomic')
    expect(layerLabel('L1')).toBe('L1 原子')
  })
  it('reads explicit layer and role', () => {
    expect(memoryLayer(fm(`${base}\nlayer: L3`))).toBe('L3')
    expect(memoryRole(fm(`${base}\nlayer_role: scenario`))).toBe('scenario')
    expect(memoryLayer(fm(`${base}\nlayer_role: core`))).toBe('L3')
  })
  it('round-trips layer through the markdown renderer', () => {
    const parsed = parseKnowledgeFrontmatter(renderKnowledgeMarkdown({
      ...fm(base), extra: { layer: 'L2', layer_role: 'scenario' },
    }, 'body'))
    expect(memoryLayer(parsed)).toBe('L2')
    expect(memoryRole(parsed)).toBe('scenario')
  })
  it('creates L2 scenario and L3 core proposals with provenance', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-layer-create-'))
    initHub(root)
    const helpers = { readSequences, writeSequences, appendLedger: (r: string, rec: any) => appendLedger(ledgerPath(r), rec) }
    const atom = commitKnowledge(root, {
      type: 'knowledge', title: 'create atom', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['n'], actor: 'human',
    }, helpers as any)
    const atom2 = commitKnowledge(root, {
      type: 'knowledge', title: 'create atom 2', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['n'], actor: 'human',
    }, helpers as any)
    const atom3 = commitKnowledge(root, {
      type: 'knowledge', title: 'create atom 3', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['n'], actor: 'human',
    }, helpers as any)
    const api = createApiState(root)
    const scenario = handleApi(api, 'POST', '/api/scenarios', {
      title: 'S', summary: 's', body: 'b', refs: [atom.id], trigger: 't', context: 'c', outcome: 'o',
    })
    expect(scenario.status).toBe(200)
    const weak = handleApi(api, 'POST', '/api/core', {
      title: 'weak C', summary: 's', body: 'b', refs: [atom.id], principle: 'p', appliesTo: 'a',
    })
    expect(weak.status).toBe(400)
    const core = handleApi(api, 'POST', '/api/core', {
      title: 'C', summary: 's', body: 'b', refs: [atom.id, atom2.id, atom3.id], principle: 'p', appliesTo: 'a',
    })
    expect(core.status).toBe(200)
    const inbox = handleApi(api, 'GET', '/api/inbox')
    const proposals = (inbox.body as any).proposals as any[]
    expect(proposals.find((p) => p.title === 'S')?.layer).toBe('L2')
    expect(proposals.find((p) => p.title === 'C')?.layer).toBe('L3')
  })
  it('updates the layer and scenario through the panel API', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-layer-'))
    initHub(root)
    const helpers = { readSequences, writeSequences, appendLedger: (r: string, rec: any) => appendLedger(ledgerPath(r), rec) }
    const entry = commitKnowledge(root, {
      type: 'knowledge', title: 'layer test', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['n'], actor: 'human',
    }, helpers as any)
    const atom = commitKnowledge(root, {
      type: 'knowledge', title: 'atom', summary: 's', scope: { level: 'global' }, tags: [], body: 'b', sourceRefs: ['n'], actor: 'human',
    }, helpers as any)
    const api = createApiState(root)
    const r = handleApi(api, 'POST', `/api/entries/${entry.id}/update`, {
      layer: 'L2',
      scenario: { trigger: 't', context: 'c', outcome: 'o', refs: [atom.id] },
    })
    expect(r.status).toBe(200)
    const detail = handleApi(api, 'GET', `/api/entries/${entry.id}`)
    expect((detail.body as any).layer).toBe('L2')
    expect((detail.body as any).scenario.trigger).toBe('t')
    expect((detail.body as any).scenario.refs[0].id).toBe(atom.id)
  })
})


