import { describe, expect, it } from 'vitest'
import { defaultDistillConfig, normalizeDistillConfig, type DistillConfig } from 'agent-memory-hub'
import {
  distillPrompt,
  distillTaskTitle,
  ensureRepairTasks,
  reconcileDistillSchedule,
  type ScheduleService,
  type ScheduleTask,
} from '../src/distill-schedule.js'
import type { RepairRequest } from 'agent-memory-hub'

class FakeSchedule implements ScheduleService {
  tasks: ScheduleTask[] = []
  private seq = 0

  async list(request: { limit?: number; offset?: number } = {}): Promise<{ items: ScheduleTask[]; total: number }> {
    const offset = request.offset ?? 0
    const limit = request.limit ?? 100
    return { items: this.tasks.slice(offset, offset + limit), total: this.tasks.length }
  }

  async create(request: Record<string, unknown>): Promise<ScheduleTask> {
    const timing = request['timing'] as Record<string, unknown>
    const target = request['target'] as Record<string, unknown>
    const task: ScheduleTask = {
      id: `task-${(this.seq += 1)}`,
      title: String(request['title']),
      status: 'active',
      prompt: String(request['prompt']),
      kind: String(timing['kind']),
      ...(timing['kind'] === 'daily'
        ? { time: String((timing['daily'] as { time?: string }).time ?? ''), timeZone: String((timing['daily'] as { time_zone?: string }).time_zone ?? '') }
        : {}),
      ...(timing['kind'] === 'weekly'
        ? {
            time: String((timing['weekly'] as { time?: string }).time ?? ''),
            timeZone: String((timing['weekly'] as { time_zone?: string }).time_zone ?? ''),
            weekdays: (timing['weekly'] as { weekdays?: number[] }).weekdays ?? [],
          }
        : {}),
      ...(timing['kind'] === 'every' ? { everySeconds: Number(timing['every_seconds'] ?? 0) } : {}),
      target: {
        kind: String(target['kind']),
        ...(target['kind'] === 'new_once' ? { sessionId: `session-${this.seq}` } : {}),
        create: target['create'] as { cwd?: string },
      },
    }
    this.tasks.push(task)
    return task
  }

  async edit(request: Record<string, unknown>): Promise<unknown> {
    const id = String(request['id'])
    const index = this.tasks.findIndex((task) => task.id === id)
    if (index < 0) return { code: 'schedule_not_found' }
    if (request['action'] === 'delete') {
      this.tasks.splice(index, 1)
      return { id, deleted: true }
    }
    const patch = (request['patch'] ?? {}) as Record<string, unknown>
    const task = this.tasks[index] as ScheduleTask
    if (typeof patch['prompt'] === 'string') task.prompt = patch['prompt']
    if (patch['active'] === true) task.status = 'active'
    const timing = patch['timing'] as Record<string, unknown> | undefined
    if (timing !== undefined) {
      task.kind = String(timing['kind'])
      if (timing['kind'] === 'daily') {
        const daily = timing['daily'] as { time?: string; time_zone?: string }
        task.time = daily.time
        task.timeZone = daily.time_zone
      }
      if (timing['kind'] === 'weekly') {
        const weekly = timing['weekly'] as { time?: string; time_zone?: string; weekdays?: number[] }
        task.time = weekly.time
        task.timeZone = weekly.time_zone
        task.weekdays = weekly.weekdays
      }
      if (timing['kind'] === 'every') task.everySeconds = Number(timing['every_seconds'] ?? 0)
    }
    const target = patch['target'] as Record<string, unknown> | undefined
    if (target !== undefined) {
      task.target = {
        kind: String(target['kind']),
        ...(target['kind'] === 'new_once' ? { sessionId: task.target?.sessionId ?? `session-${index + 100}` } : {}),
        create: target['create'] as { cwd?: string },
      }
    }
    return task
  }
}

function enabled(overrides: Partial<DistillConfig> = {}): DistillConfig {
  return normalizeDistillConfig({ ...defaultDistillConfig(), enabled: true, ...overrides })
}

describe('DSH distill schedule adapter (ADR-0031)', () => {
  it('creates one daily task at the configured local time and keeps it on the next pass', async () => {
    const service = new FakeSchedule()
    const config = enabled({ schedule: { mode: 'daily', at: '09:00', timezone: 'Asia/Shanghai' } })
    const first = await reconcileDistillSchedule(service, 'E:\\hub', config)
    expect(first.report.action).toBe('created')
    expect(service.tasks).toHaveLength(1)
    expect(service.tasks[0]?.kind).toBe('daily')
    expect(service.tasks[0]?.time).toBe('09:00:00')
    expect(service.tasks[0]?.timeZone).toBe('Asia/Shanghai')
    expect(service.tasks[0]?.target?.kind).toBe('new')

    const second = await reconcileDistillSchedule(service, 'E:\\hub', config)
    expect(second.report.action).toBe('kept')
    expect(service.tasks).toHaveLength(1)
  })

  it('maps weekly weekdays and interval to DSH timing kinds', async () => {
    const service = new FakeSchedule()
    const weekly = enabled({ schedule: { mode: 'weekly', days: ['MO', 'WE'], at: '07:30', timezone: 'UTC' } })
    await reconcileDistillSchedule(service, 'E:\\hub', weekly)
    expect(service.tasks[0]?.kind).toBe('weekly')
    expect(service.tasks[0]?.weekdays).toEqual([1, 3])

    const interval = enabled({ schedule: { mode: 'interval', timezone: 'UTC', intervalHours: 6 } })
    await reconcileDistillSchedule(service, 'E:\\hub', interval)
    expect(service.tasks[0]?.kind).toBe('every')
    expect(service.tasks[0]?.everySeconds).toBe(6 * 3600)
  })

  it('updates in place when the time or prompt changes (task id survives)', async () => {
    const service = new FakeSchedule()
    const base = enabled({ schedule: { mode: 'daily', at: '09:00', timezone: 'UTC' } })
    await reconcileDistillSchedule(service, 'E:\\hub', base)
    const id = service.tasks[0]?.id
    const moved = enabled({ schedule: { mode: 'daily', at: '10:15', timezone: 'UTC' } })
    const result = await reconcileDistillSchedule(service, 'E:\\hub', moved)
    expect(result.report.action).toBe('updated')
    expect(result.report.taskId).toBe(id)
    expect(service.tasks[0]?.time).toBe('10:15:00')
  })

  it('deletes the owned task when the schedule is disabled', async () => {
    const service = new FakeSchedule()
    await reconcileDistillSchedule(service, 'E:\\hub', enabled())
    expect(service.tasks).toHaveLength(1)
    const result = await reconcileDistillSchedule(service, 'E:\\hub', normalizeDistillConfig({ ...defaultDistillConfig(), enabled: false }))
    expect(result.report.action).toBe('disabled')
    expect(service.tasks).toHaveLength(0)
  })

  it('uses new_once + a reserved session when a model is configured, and binds it to the reserved id', async () => {
    const service = new FakeSchedule()
    const config = enabled({ model: { provider: 'deepseek-account', model: 'deepseek-flash' } })
    const result = await reconcileDistillSchedule(service, 'E:\\hub', config)
    expect(result.report.target).toBe('new_once')
    expect(service.tasks[0]?.target?.kind).toBe('new_once')
    expect(service.tasks[0]?.target?.sessionId).toBeDefined()
    expect(result.reserved.size).toBe(1)
    const [sessionId, selection] = [...result.reserved.entries()][0] ?? []
    expect(sessionId).toBe(service.tasks[0]?.target?.sessionId)
    expect(selection?.model).toBe('deepseek-flash')
  })

  it('prompt is deterministic and carries the configured scope, thresholds and tool contract', () => {
    const config = enabled({
      model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      scope: { types: ['decision'], includeTags: ['api'], excludeTags: ['secret'], destination: 'domain', domainId: 'team-a' },
      batch: { maxCandidates: 7, shardEvents: 200 },
      thresholds: { ...defaultDistillConfig().thresholds, duplicateSimilarity: 0.8, mergeSimilarity: 0.4, agingDays: 30, minEvidenceRefs: 2, minEvents: 3, queuePressure: 40 },
    })
    const prompt = distillPrompt('E:\\hub', config)
    expect(prompt).toContain('memory_distill')
    expect(prompt).toContain('memory-distill skill')
    expect(prompt).toContain('p/m @high')
    expect(prompt).toContain('types=decision')
    expect(prompt).toContain('includeTags=api')
    expect(prompt).toContain('destination=domain (team-a)')
    expect(prompt).toContain('最多 7 条')
    expect(prompt).toContain('duplicate=0.8')
    expect(prompt).toContain('每条至少 2 条证据')
    expect(prompt).toContain('memory_commit')
    expect(distillPrompt('E:\\hub', config)).toBe(prompt)
  })

  it('titles are per hub root so two hubs never fight over one task', () => {
    expect(distillTaskTitle('E:\\a\\hub')).not.toBe(distillTaskTitle('E:\\b\\hub'))
    expect(distillTaskTitle('E:\\a\\hub')).toBe(distillTaskTitle('E:\\a\\hub'))
  })

  it('creates one immediate one-shot repair task and keeps it on the next pass', async () => {
    const service = new FakeSchedule()
    const repair: RepairRequest = {
      id: 'REP-20261129140000-abcd',
      status: 'pending',
      createdAt: '2026-11-29T06:00:00.000Z',
      targetRunId: 'RUN-ERR-1',
      feedback: '范围错了，应该按项目而不是全局',
      rejectedProposalIds: ['PRO-1'],
      rejectedProposals: [{ id: 'PRO-1', type: 'knowledge', title: '错误候选', summary: 'summary' }],
      rolledBackIds: ['KNO-2'],
      attempts: 0,
    }
    const first = await ensureRepairTasks(service, 'E:\\hub', enabled(), [repair])
    expect(first[0]?.action).toBe('created')
    expect(service.tasks).toHaveLength(1)
    expect(service.tasks[0]?.kind).toBe('at')
    expect(service.tasks[0]?.title).toBe('memhub:repair:REP-20261129140000-abcd')
    expect(service.tasks[0]?.prompt).toContain('范围错了')
    const second = await ensureRepairTasks(service, 'E:\\hub', enabled(), [repair])
    expect(second[0]?.action).toBe('kept')
    expect(service.tasks).toHaveLength(1)
  })
})
