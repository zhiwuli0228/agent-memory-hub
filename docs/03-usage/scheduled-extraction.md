# 定时萃取与团队记忆协作接线指南

> ADR-0011 §4（触发器无关萃取）+ ADR-0031（定时蒸馏：面板配置 + 独立审核队列）+ ADR-0014（闭环：git 仓 = 审核流水线，腾讯 memory hub = 运行时服务）。
>
> 两条模式共用同一套底层：`extract material`（原料/水位）+ `curate`（查重/合并/老化）+ `propose`（候选，人批准）+ `distill run`（批次身份与审核队列）。选一条即可，不要同时跑两套。

## 闭环全景（三部件，各一个职责）

```
每人电脑                          git 中心仓                    腾讯 memory hub
┌─────────────────┐    ┌──────────────────────┐    ┌──────────────────┐
│ workflow 定时萃取 │    │ 个人分支 → MR 审核      │    │                  │
│ extract material │    │  · 人审：通用化/查重/意见 │    │  运行时检索服务     │
│ agent 通用化萃取  │───▶│  · 机审：validate CI   │───▶│  （复用原有能力，   │
│ memhub 批准(第一道)│    │  合入 main = 终审通过   │publish│ 不自建，大家共用） │
│ 本地深度记忆      │    │ （记忆的"源码"仓库）     │    │ （agent 查询走它）  │
└─────────────────┘    └──────────────────────┘    └──────────────────┘
        ▲                                                    │
        └────────────── sync pull 回流 ──────────────────────┘
```

- **git 中心仓**：记忆的权威文本 + 审核流水线（MR 逐条意见/拒绝/改后重推；`memhub validate` 作为 CI 机审）。合入 main = 终审通过。
- **腾讯 memory hub**：运行时检索服务（已有，复用）。单向 publish，不做第二处真相。
- **memhub**：本地工作站 + 萃取流水线 + 双闸门（本地批准 + validate CI）。不参与运行时查询路径。

## 拓扑一览（本地侧）

```
每人的电脑（无需独立服务器）
├── 本地 hub 目录（knowledge/ + pending/ + records/）
├── memhub serve            → 本地控制台（收件箱/记忆库/审计，仅自己用）
├── workflow agent + 定时任务 → 每天萃取（extract material → propose）
└── memhub sync push --branch <自己> → 推到 git 中心仓个人分支 → MR 审核
```

## 每日萃取循环（任何 workflow 平台/cron/任务计划程序）

一台机器上完整的每日循环共 6 步，全部是 memhub CLI 命令：

```powershell
$hub = 'C:\mem\my-hub'   # 本地 hub 目录

# 1. 拉增量（本地→远端，获得别人合入的新记忆）
memhub sync pull  --root $hub

# 2. 取萃取原料（自水位线以来的 ledger 事件 + 现有条目 + pending 标题，JSON）
memhub extract material --root $hub > material.json

# 3. workflow agent 读 material.json 做通用化萃取
#    → 每条结论调用 memory_propose（DSH / MCP 工具）或 memhub propose --input（无 MCP）
#    （这一步由你的 agent 平台执行，模型由平台提供）
#    → 先跑 memhub curate 看 duplicate/merge/aging，决定 supersedes 还是新条目

# 4. 人工批准（本地闸门）
memhub serve --root $hub   # 浏览器收件箱点批准；或 memhub inbox approve PRO-xxx

# 5. 验证 + 推送个人分支（MR 审查）
memhub validate --root $hub
memhub sync push  --root $hub --branch $env:USERNAME --message "daily extraction"

# 6. 推进水位线（ADR-0011 模式；ADR-0031 的 distill run finish 会自动推进）
memhub extract done --root $hub
```

## 模式 B：定时蒸馏（ADR-0031，DSH / 单机推荐）

与模式 A 的区别：**批次有身份、产物进独立审核队列、配置在面板里改、DSH 直接定时唤醒会话**。

### 1. 在面板配置（127.0.0.1:7777 →「蒸馏」）

| 配置组 | 字段 | 默认 |
| --- | --- | --- |
| 调度 | `enabled`、`schedule.mode`（daily/weekly/interval）、`at`、`days`、`timezone` | 关闭；weekly 周一 09:00 Asia/Shanghai |
| 模型 | `model.{provider,model,reasoningEffort}` | null = 宿主默认；指定时 DSH 用 `new_once` 并绑定该模型 |
| 范围 | `scope.destination`（project/domain）、`domainId`、`scope.types`、`includeTags`、`excludeTags` | project；全部类型；无标签过滤 |
| 窗口/批次 | `window.maxHours`、`window.maxEvents`、`batch.maxCandidates` | 72h / 500 事件 / 30 条 |
| 阈值 | `thresholds.duplicateSimilarity`、`mergeSimilarity`、`agingDays`、`minEvidenceRefs`、`minEvents`、`queuePressure` | 0.72 / 0.32 / 90 / 1 / 1 / 50 |
| 信任 | `trust.autoPromote`（默认关）、`autoPromoteTypes`、`dailyAutoCap`、`autoTtlDays` | 全人工 |
| 错过 | `missed.maxCatchupDays`、`concurrency` | 7 天 / forbid |

保存后：DSH 宿主把配置对齐成一条 `schedule` 任务（`memhub:distill:<hash>:<name>`），到点新建（或复用）会话，提示词要求 agent 调用 `memory_distill` 工具 + `memory-distill` skill。配置变更立即对齐，无需重启；外部调度器场景在宿主插件配置里设 `distillSchedule: false`（不是 CLI 参数）即可关掉 DSH 侧。

### 2. 一次 run 的协议（工具面，无需 shell）

```
memory_distill({ action: "due" })        # false → 不跑，读 reasons
memory_distill({ action: "start" })      # → RUN-xxxx
memory_distill({ action: "material" })   # 增量事件 + 条目索引 + scope/阈值
memory_distill({ action: "curate" })     # duplicate / merge / aging
  … 逐条 memory_propose(origin="distill", originId=RUN-xxxx, sourceRefs=[原文]) …
memory_distill({ action: "finish", runId, counts: {...} })
```

- `finish` 只在成功提交后调用：把水位推进到材料快照时间，失败可用 `fail`，水位不动、可安全重跑。
- **来源与退役**：每条提案带 `distilledFrom: [KNO-...]` 列出被蒸馏的 L1；审核卡片直接显示这些条目的标题/状态。批准时默认把来源**软废弃**（文件保留、status=deprecated），并在账本写 `knowledge.retired_by_distill`，面板可取消勾选；回退用 `memhub distill rollback --derived <KNO>`（可加 `--deprecate-derived` 连 L2 一起废弃），或在条目详情点「恢复全部来源」。
- 所有候选进「蒸馏审核」独立页签（按 run 批次分组，高风险类型强制逐条），**绝不自动入库**。
- **待确认（deferred）**：既不够入库也不该扔的候选，点「待确认」保留为参考材料（`review_state: deferred` + 原因/复核时间）；它不进入检索/curate/队列压力，但会作为 `deferred` 参考进入下一次 `extract material`。`memhub inbox reopen` 可随时恢复待审；`reject` 仍是终态（文件移除）。
- **自动修复**：整批方向不对时点批次头「这批不对，触发修复」（或 `memhub distill repair --run RUN --feedback "..."`）。它会拒绝剩余提案、回滚已批准条目（恢复 L1 来源）、写 `REP-xxxx` 请求；DSH 宿主创建 60 秒后的一次性修复任务，无 DSH 时 `distill due` 在有待修复请求时返回 0。修复运行的 `material.repair` 带反馈，产物仍进审核。
- `autoPromote` 默认关闭；即使开启也只作用于低风险类型且带日配额/TTL（产品规则：审核后方可入库）。

### 3. 外部调度器（没有 DSH / 跨宿主）

```powershell
memhub distill due --root $hub --json
# 退出码 0 才跑：
memhub distill run start --root $hub --run-id $runId --trigger schedule
memhub extract material --root $hub > material.json
memhub curate --root $hub
# … agent 读 material.json，写 proposals.json（origin=distill + originId）…
memhub propose --root $hub --input proposals.json   # 只写 pending，绝不入库
memhub distill run finish --root $hub --run-id $runId --counts '{...}'
```

平台只能注入一段 instruction 时，用 `memhub distill prompt --root $hub` 生成自包含任务提示
（配置/范围/阈值已烘焙，含 MCP + CLI 两条通道）。完整接入指南见
[portable-scheduler.md](portable-scheduler.md)（multica / cron / CI）。

`memhub distill status` 给出下次触发、上次运行、队列深度、连续零产出；`memhub distill queue` 按 run 分组列出待审批次。


## 平台接线样例

### cron / 任务计划程序（单机自用）

```powershell
# Windows 任务计划程序，每天 03:00：
node C:\path\to\memhub extract material --root C:\mem\my-hub
# 触发的命令里调用你的 agent CLI（如 claude -p / codex exec）：
#   "读取 material.json，按 instruction 萃取，对每条结论执行
#    memory_propose（MCP 工具），完成后 memhub extract done"
```

### agent-workflow 平台（如类 MulticA 工具，推荐）

1. **定时触发器**：每天一次，选自己的电脑作为执行机
2. **Agent 步骤**：执行 `memhub extract material --root <hub>`，读 JSON，
   按 instruction 萃取（通用化改写、supersedes 重萃取），逐条
   `memory_propose`（MCP）或写成 `proposals.json` 后
   `memhub propose --root <hub> --input proposals.json`（无 MCP 时；仍只写 pending）
3. **通知步骤**：推送"本轮萃取 N 条，待批准"到你常用的 IM
4. **人工步骤**：你打开本地控制台批准
5. **收尾步骤**：`memhub validate` → `memhub sync push --branch <名字>`
   → `memhub extract done`

### 团队 CI（git 服务侧，第二道闸门）

在 git 服务的 CI 里对每个 MR 运行：

```yaml
# 任意 CI 语法，核心是一条命令（非零退出 = 挡合入）：
memhub validate --root <checked-out-hub>
```

## MR 协作流（审查者的视角）

- **接纳**：MR 合入 main —— 提交者的下次 `sync pull` 自动获得
- **拒绝**：MR 关闭 —— 提交者本地条目仍在，可改后重新 push
- **提意见**：MR 评论（如"这条绑定环境了，通用化一下"）—— 提交者在
  本地用控制台"编辑（重新萃取）"或 supersedes 提案改好，push 同一分支，
  MR 自动更新，审查者再看
- **条目级长期问题**（适用性争议、过期提醒）：在 git 服务上开 issue，
  引用条目 id（如 `KNO-000012`）

## 命令速查

| 命令 | 作用 |
|---|---|
| `memhub extract material [--since]` | 萃取原料（喂给任意平台的 agent）|
| `memhub extract done [--since iso]` | 推进萃取水位线（ADR-0011 模式）|
| `memory_propose`（MCP/DSH）或 `memhub propose --input` | agent 提案（绝不直接写 knowledge/；只写 pending）|
| `memhub distill prompt` | 给非 DSH 平台的自包含任务 instruction |
| `memhub curate` | 查重/合并/老化预检（阈值读蒸馏配置）|
| `memhub distill status/due` | 调度状态 / 是否该跑（退出码 0=该跑）|
| `memhub distill run start/finish/fail` | 批次身份与收尾（finish 推进水位）|
| `memhub distill queue` | 按 run 分组列出蒸馏待审 |
| `memhub distill rollback --derived <KNO>` | 恢复某条 L2 退役的 L1 来源（可 `--deprecate-derived`）|
| `memhub inbox approve <PRO>` | 人工批准（panel 通道更常用）|
| `memhub validate` | 萃取验证闸门（本地 + CI）|
| `memhub sync init --remote <url>` | 首次接线：本地 hub ↔ 团队 git 服务 |
| `memhub sync push --branch <名字>` | 推个人分支 → MR 审查 |
| `memhub sync pull` | 同步 main 已合入的记忆 |
| `memhub serve` | 本地控制台（不是中心服务！）|

## 备选路径（当前未启用）

- **publish 出口已实现（ADR-0015）**：`memhub publish` 把批准的条目发到**你们自定义的出口**——hub.yaml 里 `publish.adapter: http`（POST 到 publish.endpoint）或 `publish.adapter: exec`（跑你们自己的脚本，stdin 收条目 JSON——腾讯风格 API 怎么变都只改脚本，memhub 不动）。增量发布走水位线（publish-state.json），失败不动水位线可重试。当前探索阶段建议用 exec：先写一个 `push-to-hub.mjs` 调你们的记忆库 API。
- **HTTP 中心枢纽**（ADR-0012）：若团队未来改为常驻中心服务统一管理，`memhub hub push|pull --remote` 已实现并有测试覆盖，配置切换即可，不是重写。
