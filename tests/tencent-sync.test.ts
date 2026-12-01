import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initHub } from '../src/core/hub.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '../src/core/ledger.js'
import { commitKnowledge, listProposals } from '../src/core/store.js'
import { getTencentKey, readTencentConfig, saveTencentConfig, setTencentKey } from '../src/core/tencent-config.js'
import { parseCoreMirror, renderCoreMirror, tencentLog, tencentPull, tencentPush, tencentPushAsync } from '../src/core/tencent-sync.js'

const helpers = {
  readSequences,
  writeSequences,
  appendLedger: (root: string, record: never) => appendLedger(ledgerPath(root), record),
}

function seed(root: string, scope: { level: 'private' } | { level: 'global' }, title: string, layer = 'L3'): string {
  return commitKnowledge(root, {
    type: 'knowledge',
    title,
    summary: `${title} 摘要`,
    scope,
    tags: ['probe'],
    body: `# ${title}\n\n正文内容 ${title}`,
    extra: { layer },
  } as never, helpers).id
}

const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = []

function installFetch(options: { failTeam?: boolean; coreContent?: string } = {}): void {
  calls.length = 0
  vi.stubGlobal('fetch', async (url: string, init: { body?: string; headers?: Headers | Record<string, string> }) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>
    const headers = init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    calls.push({ url, body, headers })
    if (url.includes('/v3/core/read')) {
      return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { content: options.coreContent ?? '' } }), { status: 200 })
    }
    if (url.includes('/v3/core/write')) {
      if (options.failTeam === true && body['team_id'] !== '') {
        return new Response(JSON.stringify({ code: 500, message: 'team channel down', request_id: 'r', data: null }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { version: 1, updated_at: '2026-12-01T00:00:00Z' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { total: 0 } }), { status: 200 })
  })
}

describe('tencent sync (ADR-0035 mirror mode: L3 core only, zero extraction)', () => {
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

  it('non-admin mirrors private L3 only; team L3 skipped; L1/L2 never enter Tencent', async () => {
    const personal = seed(root, { level: 'private' }, '个人核心原则', 'L3')
    const shared = seed(root, { level: 'global' }, '团队核心规范', 'L3')
    seed(root, { level: 'private' }, '个人原子事实', 'L1')
    seed(root, { level: 'global' }, '团队场景', 'L2')
    const result = await tencentPush(root)
    expect(result.ok).toBe(true)
    expect(result.skippedTeam).toBe(1) // 共享 L3 被门禁拦截
    const writes = calls.filter((c) => c.url.includes('/v3/core/write'))
    expect(writes).toHaveLength(1) // 只写私仓镜像
    const content = String(writes[0]?.body['content'] ?? '')
    expect(content).toContain(`## ${personal}`)
    expect(content).not.toContain(shared)
    expect(content).not.toContain('个人原子事实') // L1 不进腾讯
    expect(content).not.toContain('团队场景') // L2 不进腾讯
    // 私仓隔离：user_id=alice、team_id 空。
    expect(writes[0]?.body['user_id']).toBe('alice')
    expect(writes[0]?.body['team_id']).toBe('')
  })

  it('request follows the official V3 call spec (Bearer + service-id + identity headers; agent default omitted)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: false, admin: false })
    seed(root, { level: 'private' }, '个人核心原则')
    await tencentPush(root)
    const call = calls.find((c) => c.url.includes('/v3/core/write'))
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
    // 默认 agent_id 留空 → body 隔离字段不带 agent_id；官方写入参数 content 必填。
    expect(call?.body['agent_id']).toBeUndefined()
    expect(call?.body['user_id']).toBe('alice')
    expect(typeof call?.body['content']).toBe('string')
  })

  it('an explicit agent_id is carried in body + identity header (official multi-agent mode)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', agentId: 'agt-hub-1', pushPersonal: true, pushTeam: false, admin: false })
    seed(root, { level: 'private' }, '个人核心原则')
    await tencentPush(root)
    const call = calls.find((c) => c.url.includes('/v3/core/write'))
    expect(call?.body['agent_id']).toBe('agt-hub-1')
    expect(call?.headers['x-tdai-agent-id']).toBe('agt-hub-1')
  })

  it('admin with pushTeam mirrors shared L3 into the team isolation', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    const shared = seed(root, { level: 'global' }, '团队核心规范')
    const personal = seed(root, { level: 'private' }, '个人核心原则')
    const result = await tencentPush(root)
    expect(result.ok).toBe(true)
    expect(result.skippedTeam).toBe(0)
    const writes = calls.filter((c) => c.url.includes('/v3/core/write'))
    expect(writes).toHaveLength(2) // 私仓 + 公共仓两个镜像
    const teamCall = writes.find((c) => c.body['team_id'] === 'team-x')
    expect(teamCall?.body['user_id']).toBeUndefined()
    expect(String(teamCall?.body['content'] ?? '')).toContain(`## ${shared}`)
    expect(String(teamCall?.body['content'] ?? '')).not.toContain(`## ${personal}`)
    // 官方身份头：团队推送带 x-tdai-team-id，无 user 头（公共仓不归属个人）。
    expect(teamCall?.headers['x-tdai-team-id']).toBe('team-x')
    expect(teamCall?.headers['x-tdai-user-id']).toBeUndefined()
  })

  it('a failed mirror write lands in the outbox and replays on the next run', async () => {
    installFetch({ failTeam: true })
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    seed(root, { level: 'global' }, '团队核心规范')
    const first = await tencentPush(root)
    expect(first.outboxed).toBe(1) // 团队镜像失败入 outbox
    const outbox = readFileSync(join(root, 'records', 'tencent-outbox.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toContain('"target":"team"')
    // 重放成功 → outbox 清空。
    installFetch()
    const second = await tencentPush(root)
    expect(second.outboxed).toBe(0)
    const after = existsSync(join(root, 'records', 'tencent-outbox.jsonl')) ? readFileSync(join(root, 'records', 'tencent-outbox.jsonl'), 'utf8').trim() : ''
    expect(after).toBe('')
    const state = JSON.parse(readFileSync(join(root, 'records', 'tencent-state.json'), 'utf8')) as { outboxPending: number }
    expect(state.outboxPending).toBe(0)
  })

  it('re-push with unchanged entries is idempotent (hash skip, no extra write)', async () => {
    seed(root, { level: 'private' }, '个人核心原则')
    const first = await tencentPush(root)
    expect(first.pushed).toBe(1)
    const writesAfterFirst = calls.filter((c) => c.url.includes('/v3/core/write')).length
    const second = await tencentPush(root)
    expect(second.pushed).toBe(0)
    const writesAfterSecond = calls.filter((c) => c.url.includes('/v3/core/write')).length
    expect(writesAfterSecond).toBe(writesAfterFirst)
  })

  it('pull parses the private core mirror into pending candidates (multi-machine sync, never auto-approved)', async () => {
    seed(root, { level: 'private' }, '本机已有核心')
    // 模拟远端镜像：含本机已有条目 + 一个远端新条目（多机场景）。
    const foreignDoc = renderCoreMirror(root, 'private').content +
      `\n## KNO-999999\n- type: knowledge\n- title: 远端机器核心\n- summary: 多机同步\n- tags: multi\n- scope: private\n- updated: 2026-12-01T00:00:00.000Z\n\n远端机器推送的核心知识正文。\n`
    installFetch({ coreContent: foreignDoc })
    const result = await tencentPull(root)
    expect(result.ok).toBe(true)
    expect(result.proposed).toBe(1) // KNO-999999
    const proposals = listProposals(root)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]?.frontmatter.title).toContain('远端机器核心')
    expect(proposals[0]?.frontmatter.scope.level).toBe('private')
    const refs = String(proposals[0]?.frontmatter.extra['source_refs'] ?? proposals[0]?.frontmatter.extra['sourceRefs'] ?? '')
    expect(refs).toContain('note:tencent-core:KNO-999999')
    // 再次拉取 → 已处理，不再产生候选。
    const again = await tencentPull(root)
    expect(again.proposed).toBe(0)
    expect(again.skipped).toBeGreaterThanOrEqual(1)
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
    seed(root, { level: 'private' }, '个人核心原则')
    tencentPushAsync(root)
    // 手动模式下审核后不自动推：不产生任何网络调用。
    expect(calls).toHaveLength(0)
    // 手动一键推送才真正发送。
    const result = await tencentPush(root)
    expect(result.pushed).toBe(1)
  })

  it('manual push respects target selection (only private channel)', async () => {
    saveTencentConfig(root, { enabled: true, url: 'http://tencent.test', userId: 'alice', teamId: 'team-x', pushPersonal: true, pushTeam: true, admin: true })
    seed(root, { level: 'private' }, '个人核心原则')
    seed(root, { level: 'global' }, '团队核心规范')
    const result = await tencentPush(root, { target: 'private' })
    expect(result.pushed).toBe(1)
    const writes = calls.filter((c) => c.url.includes('/v3/core/write'))
    expect(writes).toHaveLength(1)
    expect(writes[0]?.body['team_id']).toBe('') // 只有私仓通道
  })

  it('render/parse round-trips a mirror deterministically', () => {
    seed(root, { level: 'private' }, '个人核心原则')
    const mirror = renderCoreMirror(root, 'private')
    const parsed = parseCoreMirror(mirror.content)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.title).toBe('个人核心原则')
    expect(parsed[0]?.body).toContain('正文内容')
    expect(parsed[0]?.tags).toContain('probe')
  })

  it('every push/pull appends an audit record (tencent-push-log.jsonl)', async () => {
    seed(root, { level: 'private' }, '个人核心原则')
    await tencentPush(root, { target: 'private' })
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
