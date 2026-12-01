# ADR-0035: 腾讯 TencentDB 数据面路由——个人→私仓直连，团队/部门→公共仓（管理员统一推送）

- Status: accepted
- Date: 2026-12-01
- Deciders: user (data-plane routing directive), AI (authored)
- Amends: ADR-0011 (Git-first) 的「远端只有 Git」假设——Git 仍是权威可携带层，TencentDB 增加为**受控中转存储**；ADR-0020/0023 的「私有不外流」边界保持：私仓=本人，公共仓=管理员。
- Supersedes 本 ADR 第 2/4 条的早期版本（2026-12-01 晚 revise：v0.1.94 改为 **L3 核心镜像、本地为准、零抽取**）。

## Context

用户 2026-12-01 明确数据面路由（对 ADR-0011 的调整）：

1. **个人数据**要支持**直接同步到腾讯私仓**（TencentDB），**按用户划分**：每个用户的私有知识只进该用户自己的私仓。
2. **团队/部门数据可以进入 TencentDB，但由管理员推送管理**——统一维护，让所有人都能通过腾讯公共仓使用团队知识。
3. 个人用户自建的数据中心（自己的 git 仓等）我们**不管理**，超出本系统范围。
4. **本地为准（2026-12-01 修订）**：L1/L2/L3 知识都在本地 hub 审核维护；**不要让 TencentDB 对本地知识再做 LLM 抽取**（"不想在那边再配一个大模型"），腾讯侧只做**中转存储**；同时**不要依赖腾讯的插件/SDK 接入**，只用我们自己的 HTTP 客户端。

### 官方能力边界（2026-12-01 查证官方文档 + 实例实测）

- 官方产品：云数据库 Agent Memory（TencentDB Agent Memory），[API 简介](https://cloud.tencent.com/document/product/1813/132001) / [调用方式](https://cloud.tencent.com/document/product/1813/135146)。
- 接口按四层组织：L0 `/v3/conversation/`（追加+查询+检索+删除+计数）、L1 `/v3/atomic/`（**按 ID 更新**/查询/检索/删除/计数，**无创建接口**）、L2 `/v3/scenario/`（列出/读取/**写入已存在文件**/删除/计数，**不能新建**）、L3 `/v3/core/`（读取/**写入**/计数——每个作用域一份文件、**整份覆盖**、版本递增）。
- 即：**官方可直写的层只有 L3 核心**；L1/L2 的新建只能由 L0 对话自动抽取产生。因此「本地直接推送 L1-L3」在官方通道内 = **把已审核知识镜像到 L3 核心文件**。

## Decision

TencentDB 是**受控中转存储**（非权威、零抽取），路由规则按**数据层级 × 推送者**划分：

| 数据 | 去向 | 谁推 | 隔离元组 |
| --- | --- | --- | --- |
| 个人已审核 **L3 核心**（`knowledge-private/`，scope.level=private） | TencentDB **私仓核心文件** | **任何用户（本人）** | `user_id=<本人>`，`team_id` 空 |
| 团队 / 部门已审核 **L3 核心**（`knowledge/`，共享层） | TencentDB **公共仓核心文件** | **仅管理员 hub**（`tencent.admin=true`） | `team_id=<团队>` |
| L1 原子 / L2 场景 | **不进腾讯**（本地为准） | — | — |
| 用户自建数据中心 | 不管理 | — | — |

1. **门禁（代码强制，不是文档）**：
   - 私仓 push 只接受 `scope.level === 'private'` 的 L3 核心条目；
   - 公共仓 push 只接受共享层 L3 核心条目，且**仅当** `tencent.admin === true`；非管理员 hub 遇到共享条目一律跳过并记录（`skippedTeam`），绝不推入腾讯。
2. **同步机制（镜像，2026-12-01 修订）**：push 把本地已审核的 L3 核心知识按通道渲染成一份**核心镜像文档**（`## <id>` 分节 + 元数据 + 正文，按 id 排序、内容确定不含时间戳），用官方可直写通道 `/v3/core/write` **整份覆盖**写入（每个作用域一份文件、版本递增）；内容哈希不变即跳过（幂等），失败进 outbox 幂等重放。**不做对话写入、不依赖腾讯侧 LLM 抽取**。pull 读回私仓核心文件（`/v3/core/read`），按 `## <id>` 解析，本地没有且未处理过的条目 → 生成 **pending 候选**（人批准后才入库）——支撑多机场景：A 机推、B 机拉。写路径官方约束：`core/write` 必须带 `content`（必填），L2 场景写入只能覆盖已存在文件（新文件 404），L1 无直接写端点——均与实例实测一致。
3. **配置**：`records/tencent.json`（enabled / url / serviceId / userId / teamId / agentId / admin / pushPersonal / pushTeam / **autoPush**），user_key 加密存 `records/tencent-secrets.json`（复用 federation 的 AES-GCM key）。
4. **推送模式（默认手动）**：`autoPush=false`（默认）→ 审核入库/更新/废弃**不自动推送**，由用户在面板「一键推送」或 `memhub tencent push` 手动选择通道；`autoPush=true`（实时推送开关）→ 审核后自动触发 + 300s 定时兜底。手动推送支持**选择通道**：`target=private|team|all`（私仓/公共仓镜像）。类 git 提交：**每次 push/pull 追加一条审计记录**（`records/tencent-push-log.jsonl`：时间、模式 manual/auto、通道、镜像数/条目数、成败、错误），面板「推送/同步记录」可查。
5. **默认零网络**（不变量 4）：`tencent.enabled=false` 时无任何请求、不初始化 client、不注册定时器；`autoPush=false` 时审核路径也不触发腾讯请求（只有 GitHub 备份推送不受影响）。
6. **连接方式（对齐官方）**：官方 V3 调用方式——全 POST + JSON、`Authorization: Bearer <API Key>` + `x-tdai-service-id`、信封 `{code,message,request_id,data}`、可选身份头 `x-tdai-user-id / x-tdai-team-id / x-tdai-agent-id`。`agent_id` 留空=default agent（自托管实例最稳）；官方云实例多 Agent 场景显式填控制台注册的 agent_id。官方推荐接入 = 控制台云实例三要素（endpoint + API Key + 实例 ID）HTTPS 公网直连；自托管数据面（8420）监听 `0.0.0.0`，安全组放行后可直接 `url=http://43.138.213.197:8420`，未放行时回退 SSH 本地转发 + `url=http://127.0.0.1:8420`。鉴权每用户独立 API Key（`sk-...`）。

## Consequences

- 成员 hub：只推自己的私仓 L3 核心；团队知识留在 Git（central.git + GitHub backup），管理员统一镜像到公共仓核心文件。
- 管理员 hub：额外把团队/部门 L3 核心镜像进公共仓 → 全员可经腾讯侧读取，统一维护。
- **L1/L2 不进腾讯**：本地检索/审核/沉淀是唯一事实源；腾讯侧只是 L3 核心的可读镜像（可被其他机器/agent 读取，但不会回流成抽取噪声）。
- 需要腾讯账号体系：每个 hub 配自己的 user_key；管理员 hub 另配 team_id。
- 腾讯侧核心文件是**整份覆盖**：本地 L3 条目的增删改在下一次 push 时同步（内容不变版本不增，天然幂等）。

## 验证

- 真机（2026-12-01，v0.1.94）：`/v3/core/write` 写私仓/公共仓核心文件、`/v3/core/read` 读回；A 机镜像写入后 B 机 pull 生成候选；L1 条目不出现在镜像中；相同内容重推 `pushed=0`。15 项验收全过（见 `scripts/cloud-e2e/accept-tencent-unified.sh`）。
