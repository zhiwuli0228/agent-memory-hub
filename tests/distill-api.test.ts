import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { createApiState, handleApi } from '../src/transport/server.js'

function state() {
  const root = mkdtempSync(join(tmpdir(), 'amh-distill-api-'))
  initHub(root)
  return createApiState(root, undefined, {
    models: [{ provider: 'p', providerName: 'P', model: 'm', modelName: 'M', reasoningEfforts: [{ id: 'high', name: 'High' }] }],
    presets: ['standard'],
    scheduleDriver: 'dsh',
  })
}

describe('distill panel API (ADR-0031)', () => {
  it('round-trips model / scope / thresholds and exposes host capabilities', () => {
    const api = state()
    const before = handleApi(api, 'GET', '/api/distill')
    expect(before.status).toBe(200)
    const body = before.body as { config: { model: unknown; scope: { destination: string } }; capabilities: { models: unknown[] } }
    expect(body.config.model).toBeNull()
    expect(body.config.scope.destination).toBe('project')
    expect(body.capabilities.models).toHaveLength(1)

    const saved = handleApi(api, 'POST', '/api/distill/config', {
      config: {
        enabled: true,
        model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        scope: { destination: 'domain', domainId: 'team-a', types: ['decision'] },
        thresholds: { duplicateSimilarity: 0.81, minEvents: 2 },
      },
    })
    expect(saved.status).toBe(200)
    const after = handleApi(api, 'GET', '/api/distill').body as {
      config: { model: { model: string }; scope: { destination: string }; thresholds: { duplicateSimilarity: number; minEvents: number } }
      nextAt: string | null
    }
    expect(after.config.model.model).toBe('m')
    expect(after.config.scope.destination).toBe('domain')
    expect(after.config.thresholds.duplicateSimilarity).toBe(0.81)
    expect(after.config.thresholds.minEvents).toBe(2)
    expect(after.nextAt).not.toBeNull()
  })

  it('curate uses the saved thresholds and reports counts', () => {
    const api = state()
    handleApi(api, 'POST', '/api/distill/config', { config: { thresholds: { duplicateSimilarity: 0.9, agingDays: 7 } } })
    const response = handleApi(api, 'GET', '/api/distill/curate')
    expect(response.status).toBe(200)
    const body = response.body as { thresholds: { duplicateSimilarity: number; agingDays: number }; counts: Record<string, number> }
    expect(body.thresholds.duplicateSimilarity).toBe(0.9)
    expect(body.thresholds.agingDays).toBe(7)
    expect(typeof body.counts['duplicates']).toBe('number')
  })

  it('finish advances the watermark and a staged batch is not due again', () => {
    const api = state()
    handleApi(api, 'POST', '/api/distill/config', { config: { enabled: true, schedule: { mode: 'daily', at: '00:00', timezone: 'UTC' } } })
    const start = handleApi(api, 'POST', '/api/distill/run', { action: 'start', runId: 'RUN-API-1' }).body as { run: { window: { to: string }; model?: string } }
    const finish = handleApi(api, 'POST', '/api/distill/run', { action: 'finish', runId: 'RUN-API-1', counts: { proposed: 0 } }).body as {
      run: { status: string }
      watermarkAfter: string
    }
    expect(finish.run.status).toBe('staged')
    expect(finish.watermarkAfter).toBe(start.run.window.to)
    const after = handleApi(api, 'GET', '/api/distill').body as { due: boolean; lastRun: { id: string } }
    expect(after.lastRun.id).toBe('RUN-API-1')
    expect(after.due).toBe(false)
  })

  it('missing runId on start is a validation error', () => {
    const api = state()
    expect(handleApi(api, 'POST', '/api/distill/run', { action: 'start' }).status).toBe(400)
  })
})
