/**
 * TencentDB 受控数据面配置（ADR-0035）。
 *
 * records/tencent.json        —— 非敏感配置（enabled/url/隔离/admin 开关/推送模式）
 * records/tencent-secrets.json —— user_key 的 AES-256-GCM 密文（复用 federation key）
 *
 * 默认零网络：enabled=false 时调用方不初始化 client、不发任何请求。
 * 推送模式：autoPush=false（默认）→ 手动推送，审核/定时不自动推送；
 *           autoPush=true  → 实时推送，审核入库/更新/废弃后自动触发。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic.js'
import { decryptSecret, encryptSecret } from './federation-registry.js'

export interface TencentSyncConfig {
  enabled: boolean
  /** 数据面地址，例如 http://43.138.213.197:8420。 */
  url: string
  /** x-tdai-service-id，默认 default。 */
  serviceId: string
  /** 本人 user_id：私仓隔离（user_id=<本人>，team_id 空）。 */
  userId: string
  /** 团队 team_id：公共仓隔离（team_id=<团队>）；admin hub 推送共享层用。 */
  teamId: string
  agentId: string
  /** 管理员 hub：允许把团队/部门共享层推进公共仓。 */
  admin: boolean
  /** 允许推送个人知识到私仓。 */
  pushPersonal: boolean
  /** 允许推送共享层到公共仓（仅 admin 生效）。 */
  pushTeam: boolean
  /**
   * 推送模式：false=手动（默认，审核后不自动推，用户一键选择推送）；
   * true=实时（审核入库/更新/废弃后自动触发 + 300s 定时兜底）。
   */
  autoPush: boolean
  /** 单次请求超时 ms。 */
  timeoutMs: number
  updatedAt: string
}

/**
 * 数据面默认地址：自托管数据面（43.138.213.197:8420）。
 * 官方云实例：填控制台「API 接入信息」的 endpoint（如 https://memory.tdai.tencentyun.com），service_id 填实例 ID（tdai-mem-xxx）。
 * 云机上 / 走隧道时显式配 http://127.0.0.1:8420。
 */
const DEFAULT_URL = 'http://43.138.213.197:8420'

/**
 * 官方 V3 语义：记忆抽取以 agent_id 为粒度（SDK 必填）。留空 = default agent。
 * 自托管数据面（8420）默认留空（default agent，抽取/查询行为最稳）；
 * 官方云实例多 Agent 场景再显式填控制台注册的 agent_id。
 */
const DEFAULT_AGENT_ID = ''

function configPath(root: string): string {
  return join(root, 'records', 'tencent.json')
}

function secretsPath(root: string): string {
  return join(root, 'records', 'tencent-secrets.json')
}

export function readTencentConfig(root: string): TencentSyncConfig {
  const raw: Partial<TencentSyncConfig> = (() => {
    const path = configPath(root)
    if (!existsSync(path)) return {}
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Partial<TencentSyncConfig>
    } catch {
      return {}
    }
  })()
  return {
    enabled: raw.enabled === true,
    url: typeof raw.url === 'string' && raw.url.trim() !== '' ? raw.url.trim() : DEFAULT_URL,
    serviceId: typeof raw.serviceId === 'string' && raw.serviceId.trim() !== '' ? raw.serviceId.trim() : 'default',
    userId: typeof raw.userId === 'string' ? raw.userId : '',
    teamId: typeof raw.teamId === 'string' ? raw.teamId : '',
    agentId: typeof raw.agentId === 'string' && raw.agentId.trim() !== '' ? raw.agentId.trim() : DEFAULT_AGENT_ID,
    admin: raw.admin === true,
    pushPersonal: raw.pushPersonal === true,
    pushTeam: raw.pushTeam === true,
    autoPush: raw.autoPush === true,
    timeoutMs: Math.max(1_000, Math.min(60_000, Number(raw.timeoutMs) || 10_000)),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

export function saveTencentConfig(root: string, input: Partial<TencentSyncConfig>): TencentSyncConfig {
  const current = readTencentConfig(root)
  const next: TencentSyncConfig = {
    enabled: input.enabled === true,
    url: typeof input.url === 'string' && input.url.trim() !== '' ? input.url.trim() : current.url,
    serviceId: typeof input.serviceId === 'string' && input.serviceId.trim() !== '' ? input.serviceId.trim() : current.serviceId,
    userId: typeof input.userId === 'string' ? input.userId : current.userId,
    teamId: typeof input.teamId === 'string' ? input.teamId : current.teamId,
    agentId: typeof input.agentId === 'string' ? input.agentId : current.agentId,
    admin: input.admin === true,
    pushPersonal: input.pushPersonal === true,
    pushTeam: input.pushTeam === true,
    autoPush: input.autoPush === true,
    timeoutMs: Math.max(1_000, Math.min(60_000, Number(input.timeoutMs) || current.timeoutMs)),
    updatedAt: new Date().toISOString(),
  }
  atomicWrite(configPath(root), JSON.stringify(next, null, 2) + '\n')
  return next
}

export function hasTencentKey(root: string): boolean {
  const path = secretsPath(root)
  if (!existsSync(path)) return false
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { apiKey?: string }
    return typeof raw.apiKey === 'string' && raw.apiKey !== ''
  } catch {
    return false
  }
}

/** 解密 user_key；未配置或不可解密返回 ''. */
export function getTencentKey(root: string): string {
  const path = secretsPath(root)
  if (!existsSync(path)) return ''
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { apiKey?: string }
    if (typeof raw.apiKey !== 'string' || raw.apiKey === '') return ''
    return decryptSecret(root, raw.apiKey)
  } catch {
    return ''
  }
}

/** 设置 user_key（加密落盘）；key === '' 时删除。 */
export function setTencentKey(root: string, key: string): void {
  const clean = key.trim()
  if (clean === '') {
    atomicWrite(secretsPath(root), JSON.stringify({ apiKey: '' }) + '\n')
    return
  }
  atomicWrite(secretsPath(root), JSON.stringify({ apiKey: encryptSecret(root, clean) }) + '\n')
}
