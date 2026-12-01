import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, listProposals } from '../src/core/store.js'
import { getTencentKey, readTencentConfig, saveTencentConfig, setTencentKey } from '../src/core/tencent-config.js'
import { tencentLog, tencentPull, tencentPush, tencentPushAsync } from '../src/core/tencent-sync.js'

const helpers = {
  readSequences,
  writeSequences,
  appendLedger: (root: string, record: never) => appendLedger(ledgerPath(root), record),
}

function seed(root: string, scope: { level: 'private' } | { level: 'global' }, title: string): string {
  return commitKnowledge(root, {
    type: 'knowledge',
    title,
    summary: `${title} 摘要`,
    scope,
    tags: ['probe'],
    body: `# ${title}\n\n正文内容 ${title}`,
  } as never, helpers).id
}

const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = []

function installFetch(options: { failTeam?: boolean } = {}): void {
  calls.length = 0
  vi.stubGlobal('fetch', async (url: string, init: { body?: string; headers?: Headers | Record<string, string> }) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>
    const headers = init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    calls.push({ url, body, headers })
    if (url.includes('/v3/scenario/ls')) {
      return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { entries: [], total: 0 } }), { status: 200 })
    }
    if (url.includes('/v3/atomic/query')) {
      return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { items: [{ id: 'at-1', type: 'episodic', content: '私仓记忆内容' }], total: 1 } }), { status: 200 })
    }
    if (options.failTeam === true && body['team_id'] !== '') {
      return new Response(JSON.stringify({ code: 500, message: 'team channel down', request_id: 'r', data: null }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { accepted_ids: ['msg-1'] } }), { status: 200 })
  })
}

describe('tencent sync (ADR-0035 routing gates)', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'amh-tencent-'))
    initHub(root)
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', pushPersonal: true, pushTeam: false, admin: false })
    setTencentKey(root, 'sk-test-key')
    installFetch()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('non-admin pushes private entries only; team entries are skipped, never sent', async () => {
    const personal = seed(root, { level: 'private' }, '个人记忆')
    const shared = seed(root, { level: 'global' }, '团队记忆')
    const result = await tencentPush(root)
    expect(result.ok).toBe(true)
    expect(result.skippedTeam).toBe(1)
    const paths = calls.map((c) => c.url)
    expect(paths.some((u) => u.includes('/v3/conversation/add'))).toBe(true)
    const pushedIds = calls.map((c) => String(c.body['session_id'] ?? ''))
    expect(pushedIds.some((s) => s.includes(personal))).toBe(true)
    expect(pushedIds.some((s) => s.includes(shared))).toBe(false)
    // 私仓隔离：user_id=alice、team_id 空。
    const personalCall = calls.find((c) => String(c.body['session_id'] ?? '').includes(personal))
    expect(personalCall?.body['user_id']).toBe('alice')
    expect(personalCall?.body['team_id']).toBe('')
    // 成对写入：user + assistant（腾讯 L1 抽取只对成对对话产出场景）。
    const messages = personalCall?.body['messages'] as Array<{ role: string; content: string }>
    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
  })

  it('request follows the official V3 call spec (Bearer + service-id + identity headers; agent default omitted)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: false, admin: false })
    seed(root, { level: 'private' }, '个人记忆')
    await tencentPush(root)
    const call = calls.find((c) => c.url.includes('/v3/conversation/add'))
    expect(call).toBeDefined()
    // 官方调用方式（1813/135146）：Authorization Bearer + x-tdai-service-id。
    expect(call?.headers['authorization']).toBe('Bearer sk-test-key')
    expect(call?.headers['x-tdai-service-id']).toBe('default')
    expect(call?.headers['content-type']).toContain('application/json')
    // 官方身份头（审计 / 资产自动注册）。
    expect(call?.headers['x-tdai-user-id']).toBe('alice')
    // 私仓隔离 team_id 为空 → 不发送团队头；agent 默认留空（default agent）→ 不发送 agent 头。
    expect(call?.headers['x-tdai-team-id']).toBeUndefined()
    expect(call?.headers['x-tdai-agent-id']).toBeUndefined()
    expect(typeof call?.headers['x-request-id']).toBe('string')
    // 默认 agent_id 留空 → body 隔离字段不带 agent_id。
    expect(call?.body['agent_id']).toBeUndefined()
    expect(call?.body['user_id']).toBe('alice')
  })

  it('an explicit agent_id is carried in body + identity header (official multi-agent mode)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', agentId: 'agt-hub-1', pushPersonal: true, pushTeam: false, admin: false })
    seed(root, { level: 'private' }, '个人记忆')
    await tencentPush(root)
    const call = calls.find((c) => c.url.includes('/v3/conversation/add'))
    expect(call?.body['agent_id']).toBe('agt-hub-1')
    expect(call?.headers['x-tdai-agent-id']).toBe('agt-hub-1')
  })

  it('admin with pushTeam sends shared entries to the team isolation', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    const shared = seed(root, { level: 'global' }, '团队记忆')
    const result = await tencentPush(root)
    expect(result.ok).toBe(true)
    expect(result.skippedTeam).toBe(0)
    const teamCall = calls.find((c) => String(c.body['session_id'] ?? '').includes(shared))
    expect(teamCall?.body['team_id']).toBe('team-x')
    expect(teamCall?.body['user_id']).toBeUndefined()
    // 官方身份头：团队推送带 x-tdai-team-id（资产注册），无 user 头（公共仓不归属个人）。
    expect(teamCall?.headers['x-tdai-team-id']).toBe('team-x')
    expect(teamCall?.headers['x-tdai-user-id']).toBeUndefined()
  })

  it('a failed push lands in the outbox and replays on the next run', async () => {
    installFetch({ failTeam: true })
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    seed(root, { level: 'global' }, '团队记忆')
    const first = await tencentPush(root)
    expect(first.outboxed).toBe(1)
    const outbox = readFileSync(join(root, 'records', 'tencent-outbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
    expect(outbox).toHaveLength(1)
    // 重放成功 → outbox 清空。
    installFetch()
    const second = await tencentPush(root)
    expect(second.outboxed).toBe(0)
    const after = existsSync(join(root, 'records', 'tencent-outbox.jsonl')) ? readFileSync(join(root, 'records', 'tencent-outbox.jsonl'), 'utf8').trim() : ''
    expect(after).toBe('')
    const state = JSON.parse(readFileSync(join(root, 'records', 'tencent-state.json'), 'utf8')) as { outboxPending: number }
    expect(state.outboxPending).toBe(0)
  })

  it('pull turns private-store atomics into pending candidates (never auto-approved)', async () => {
    const result = await tencentPull(root)
    expect(result.ok).toBe(true)
    expect(result.proposed).toBe(1)
    const proposals = listProposals(root)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]?.frontmatter.scope.level).toBe('private')
    expect(proposals[0]?.frontmatter.extra['source_refs'] ?? proposals[0]?.frontmatter.extra['sourceRefs']).toBeTruthy()
  })

  it('stores the user_key encrypted (no plaintext in records) and round-trips', () => {
    expect(getTencentKey(root)).toBe('sk-test-key')
    const raw = readFileSync(join(root, 'records', 'tencent-secrets.json'), 'utf8')
    expect(raw).not.toContain('sk-test-key')
    expect(readTencentConfig(root).enabled).toBe(true)
    expect(readTencentConfig(root).pushPersonal).toBe(true)
    expect(readTencentConfig(root).admin).toBe(false)
  })

  it('defaults to manual push (autoPush=false): real-time async push is a no-op', async () => {
    expect(readTencentConfig(root).autoPush).toBe(false)
    seed(root, { level: 'private' }, '个人记忆')
    tencentPushAsync(root)
    // 手动模式下审核后不自动推：不产生任何网络调用。
    expect(calls).toHaveLength(0)
    // 手动一键推送才真正发送。
    const result = await tencentPush(root)
    expect(result.pushed).toBe(1)
  })

  it('manual push respects target selection (only private channel)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    seed(root, { level: 'private' }, '个人记忆')
    const shared = seed(root, { level: 'global' }, '团队记忆')
    const result = await tencentPush(root, { target: 'private' })
    expect(result.pushed).toBe(1)
    const pushedSessions = calls.map((c) => String(c.body['session_id'] ?? ''))
    expect(pushedSessions.some((s) => s.includes(shared))).toBe(false)
  })

  it('manual push respects id selection (only listed entries)', async () => {
    const a = seed(root, { level: 'private' }, '个人记忆A')
    seed(root, { level: 'private' }, '个人记忆B')
    const result = await tencentPush(root, { ids: [a] })
    expect(result.pushed).toBe(1)
    const pushedSessions = calls.map((c) => String(c.body['session_id'] ?? ''))
    expect(pushedSessions.some((s) => s.includes(a))).toBe(true)
    expect(pushedSessions.some((s) => s.includes('B'))).toBe(false)
  })

  it('every push/pull appends an audit record (tencent-push-log.jsonl)', async () => {
    seed(root, { level: 'private' }, '个人记忆')
    await tencentPush(root, { target: 'private', ids: [] })
    const log = tencentLog(root)
    expect(log).toHaveLength(1)
    expect(log[0]?.kind).toBe('push')
    expect(log[0]?.mode).toBe('manual')
    expect(log[0]?.target).toBe('private')
    expect(log[0]?.ok).toBe(true)
    expect(log[0]?.pushed).toBe(1)
    await tencentPull(root)
    const log2 = tencentLog(root)
    expect(log2).toHaveLength(2)
    expect(log2[0]?.kind).toBe('pull')
  })
})
