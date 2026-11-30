# ADR-0035: 腾讯 TencentDB 数据面路由——个人→私仓直连，团队/部门→公共仓（管理员统一推送）

- Status: accepted
- Date: 2026-12-01
- Deciders: user (data-plane routing directive), AI (authored)
- Amends: ADR-0011 (Git-first) 的「远端只有 Git」假设——Git 仍是权威可携带层，TencentDB 增加为**受控数据面**；ADR-0020/0023 的「私有不外流」边界保持：私仓=本人，公共仓=管理员。

## Context

用户 2026-12-01 明确数据面路由（对 ADR-0011 的调整）：

1. **个人数据**要支持**直接同步到腾讯私仓**（TencentDB），**按用户划分**：每个用户的私有知识只进该用户自己的私仓。
2. **团队/部门数据可以进入 TencentDB，但由管理员推送管理**——统一维护，让所有人都能通过腾讯公共仓使用团队知识。
3. 个人用户自建的数据中心（自己的 git 仓等）我们**不管理**，超出本系统范围。

### 现状（2026-12-01 真机探针，43.138.213.197）

- 数据面 = `tdai-memory-core`（8420，v3 API）：`/v3/atomic/count|query|search`、`/v3/scenario/ls|read`、`/v3/conversation/add|query` 全部可用；隔离字段 `team_id/agent_id/user_id/task_id` 放 body。
- 写路径：
  - **新知识**只能走 `/v3/conversation/add`（L0 消息，腾讯异步抽取为 L1/L2）——`scenario/write` 只能更新**已存在**的场景文件（新文件 404），没有 L1 直接写端点。
  - 读路径：私仓/公共仓按隔离元组区分（`team_id` 空 + `user_id`=本人 → 个人空间；`team_id`=团队 → 团队空间）。
- 上一代融合（dsh-memory-hub 0.7.0）已验证读通；写侧缺口即「无法直接写新 L1」——本 ADR 沿用 conversation 通道 + outbox。

## Decision

TencentDB 是**受控数据面**（非权威），路由规则按**数据层级 × 推送者**划分：

| 数据 | 去向 | 谁推 | 隔离元组 |
| --- | --- | --- | --- |
| 个人（`knowledge-private/`，scope.level=private） | TencentDB **私仓** | **任何用户（本人）** | `user_id=<本人>`，`team_id` 空 |
| 团队 / 部门（`knowledge/`，共享层） | TencentDB **公共仓** | **仅管理员 hub**（`tencent.admin=true`） | `team_id=<团队>` |
| 用户自建数据中心 | 不管理 | — | — |

1. **门禁（代码强制，不是文档）**：
   - 私仓 push 只接受 `scope.level === 'private'` 的条目；
   - 公共仓 push 只接受共享层条目，且**仅当** `tencent.admin === true`；非管理员 hub 遇到共享条目一律跳过并记录（`skippedTeam`），绝不推入腾讯。
2. **同步机制**：沿用上一代 bridge——push 走 `/v3/conversation/add`（L0 消息，腾讯侧异步抽取）+ outbox（离线队列，幂等重放）；更新已存在场景可走 `/v3/scenario/write`（确定性）。pull 把腾讯 L1/L2 增量转为本地 **pending 候选**（人批准后才入库，不变量 2）。写通道两个实测约束：① 必须**成对**（user + assistant）消息，单条 user 消息抽取 0 条；② 消息要**自然陈述**（`记一条个人/团队记忆：<标题>。摘要：<摘要>。<正文>`），元数据块式内容被 LLM 判为不可记忆（`l1-empty/empty_scenes`）。
3. **配置**：`records/tencent.json`（enabled / url / serviceId / userId / teamId / admin / pushPersonal / pushTeam），user_key 加密存 `records/tencent-secrets.json`（复用 federation 的 AES-GCM key）。
4. **默认零网络**（不变量 4）：`tencent.enabled=false` 时无任何请求、不初始化 client、不注册定时器。

## Consequences

- 成员 hub：只推自己的私仓（个人知识）；团队知识留在 Git（central.git + GitHub backup），成员需要时经 Git 或腾讯公共仓读取。
- 管理员 hub：额外把团队/部门知识推进公共仓 → 全员可通过腾讯侧（tools/注入）使用，统一维护。
- Tencent 侧抽取是异步、非确定性的——公共仓内容以腾讯抽取结果为准；Git 仍是权威（可溯源、可审核）。
- 需要腾讯账号体系：每个 hub 配自己的 user_key；管理员 hub 另配 team_id。
- 不再建议「不常用的只走远端 TencentDB」作为唯一方案——Git 冷热分层（sparse/按需取文件）另行设计（ADR 待补），TencentDB 是共享/私有的**运行时通道**。

## 验证

- 真机（2026-12-01）：8420 `/v3/atomic/count` user 隔离生效；`/v3/conversation/add` 返回 `accepted_ids`（写通）；`/v3/scenario/write` 对已有文件可写、新文件 404；`/v3/scenario/ls|read` 读通。
