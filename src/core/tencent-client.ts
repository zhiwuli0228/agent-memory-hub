import { randomUUID } from 'node:crypto'

/**
 * 腾讯云数据库 Agent Memory v3 API 客户端（ADR-0035 受控数据面）。
 *
 * 只做 HTTP 封装：无状态、无 DSH 依赖、全部调用带超时与结构化错误。
 * 只在 `tencent.enabled === true` 时被实例化；关闭时没有任何网络请求。
 *
 * 官方 V3 API（cloud.tencent.com/document/product/1813/135146「调用方式」、
 * 135167「写入核心记忆」、真机探针 43.138.213.197:8420 验证）：
 * - 所有端点 POST + JSON，信封 `{code, message, request_id, data}`；
 * - 请求头：`Authorization: Bearer <API Key>` + `x-tdai-service-id`（必填），
 *   `x-tdai-user-id / x-tdai-team-id / x-tdai-agent-id / x-request-id`（可选，审计/资产注册）；
 * - 隔离字段 `team_id / user_id / agent_id / task_id` 放 body（body 优先于 header）；
 * - 私仓 = `user_id=<本人>` + `team_id` 空；公共仓 = `team_id=<团队>`；
 * - **写入通道（本地为准，不依赖腾讯抽取）**：L3 核心记忆 `/v3/core/write`
 *   ——每个 (team, agent) 作用域一份文件、整份覆盖、版本递增（内容相同版本不增）；
 *   L1 原子 / L2 场景官方**没有新建接口**（只能由 L0 对话抽取产出 + 按 ID 更新），
 *   因此本客户端不提供对话写入，避免把本地已审核知识再交给腾讯侧 LLM 抽取。
 */

export interface TencentConfig {
  /** 数据面地址，例如 http://43.138.213.197:8420 或官方云实例 https://memory.tdai.tencentyun.com。 */
  url: string
  /** 鉴权 user_key（Bearer）。从 records 加密存储读取，不落明文。 */
  apiKey: string
  /** x-tdai-service-id，默认 default。 */
  serviceId: string
  teamId: string
  agentId: string
  userId: string
  taskId: string
  /** 单次请求超时 ms。 */
  timeoutMs: number
}

export interface TencentEnvelope<T> {
  code: number
  message: string
  request_id: string
  data: T
}

export class TencentError extends Error {
  readonly status: number | null
  readonly code: string

  constructor(message: string, options: { status?: number | null; code?: string } = {}) {
    super(message)
    this.name = 'TencentError'
    this.status = options.status ?? null
    this.code = options.code ?? 'TENCENT_ERROR'
  }
}

export interface TencentClientOptions {
  config: TencentConfig
  /** 注入 fetch 便于测试；默认用全局 fetch。 */
  fetchImpl?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 10_000

export class TencentClient {
  private readonly config: TencentConfig
  private readonly fetchImpl: typeof fetch

  constructor(options: TencentClientOptions) {
    this.config = options.config
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as typeof fetch)
  }

  get baseUrl(): string {
    return this.config.url.replace(/\/+$/, '')
  }

  private isolation(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      team_id: this.config.teamId,
      ...(this.config.agentId === '' ? {} : { agent_id: this.config.agentId }),
      ...(this.config.userId === '' ? {} : { user_id: this.config.userId }),
      ...(this.config.taskId === '' ? {} : { task_id: this.config.taskId }),
      ...extra,
    }
  }

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs || DEFAULT_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
          'x-tdai-service-id': this.config.serviceId,
          // 官方 V3 身份头（调用方式文档 + 官方 SDK）：审计/资产自动注册用，可选。
          ...(this.config.userId === '' ? {} : { 'x-tdai-user-id': this.config.userId }),
          ...(this.config.teamId === '' ? {} : { 'x-tdai-team-id': this.config.teamId }),
          ...(this.config.agentId === '' ? {} : { 'x-tdai-agent-id': this.config.agentId }),
          'x-request-id': randomUUID(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let envelope: TencentEnvelope<T> | null = null
      try {
        envelope = JSON.parse(text) as TencentEnvelope<T>
      } catch {
        throw new TencentError(`tencent ${path}: non-JSON response (${response.status})`, { status: response.status })
      }
      if (!response.ok) {
        const message = typeof envelope?.message === 'string' ? envelope.message : `HTTP ${response.status}`
        throw new TencentError(`tencent ${path}: ${message}`, { status: response.status, code: envelope?.code === undefined ? 'HTTP_ERROR' : String(envelope.code) })
      }
      if (envelope === null || envelope.code !== 0) {
        throw new TencentError(`tencent ${path}: code ${envelope?.code ?? 'null'} ${envelope?.message ?? ''}`.trim(), {
          status: response.status,
          code: String(envelope?.code ?? 'BIZ_ERROR'),
        })
      }
      return envelope.data
    } catch (error) {
      if (error instanceof TencentError) throw error
      if (error instanceof Error && error.name === 'AbortError') {
        throw new TencentError(`tencent ${path}: timeout after ${this.config.timeoutMs}ms`, { code: 'TIMEOUT' })
      }
      throw new TencentError(`tencent ${path}: ${(error as Error).message}`, { code: 'NETWORK_ERROR' })
    } finally {
      clearTimeout(timeout)
    }
  }

  /** 只读连通性（L1 计数）。失败说明配置/网络有问题。 */
  async ping(): Promise<{ total: number }> {
    return this.post<{ total: number }>('/v3/atomic/count', this.isolation())
  }

  /**
   * 写入 L3 核心记忆文件（官方可直写层：每个 (team_id, agent_id) 作用域一份文件，
   * 每次写入整份覆盖、版本递增；内容与当前相同版本不增 → 天然幂等）。
   * 本地已审核的 L3 核心知识以「镜像文档」整份写入，腾讯侧纯存储、零抽取。
   */
  async coreWrite(content: string): Promise<{ version?: number; updated_at?: string }> {
    return this.post<{ version?: number; updated_at?: string }>('/v3/core/write', this.isolation({ content }))
  }

  /** 读取当前作用域的 L3 核心记忆文件内容（空作用域返回 ''）。 */
  async coreRead(): Promise<string> {
    const data = await this.post<{ content?: string | null; version?: number; updated_at?: string }>('/v3/core/read', this.isolation())
    return typeof data.content === 'string' ? data.content : ''
  }
}
