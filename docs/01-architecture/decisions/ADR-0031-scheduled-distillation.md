# ADR-0031: 定时蒸馏——配置在面板、执行在宿主、审核独立成队列

日期：2026-11-29　状态：accepted

## 背景

ADR-0011 的萃取协议是触发器无关的：`extract material` 给原料、agent 提案、人批准、
`extract done` 推水位。它解决了"谁来跑"，但没解决四个产品问题：

1. **配置没有归属**：调度时间、窗口、模型、范围、阈值散落在调度器/提示词/代码里，
   使用者无法在界面上看清"下一次会发生什么"。
2. **批次没有身份**：一次萃取产出的 10–30 条提案与日常随手记录的 1 条混在同一个
   收件箱；审核上下文不同（无会话上下文 vs 刚发生的事），混审必然劣化。
3. **水位与提交不是事务**：中途失败或重跑会重复消费同一段事件，产出孪生提案。
4. **触发绑宿主**：DSH 有 `schedule`，Claude Code/Codex 没有统一调度器；把调度写进
   宿主就把非 DSH 用户堵死了。

## 决策

### 1. 配置是数据，不是 cron 字符串

`config/distill.json`（`records/distill/config.json`）保存结构化配置，面板直接映射：

- `schedule`：daily / weekly / interval + 本地墙钟时间 + IANA 时区
- `model`：`{provider, model, reasoningEffort?}`（null = 宿主默认）
- `scope`：`destination`（project/domain）、`types`、`includeTags`、`excludeTags`
- `window` / `batch`：单轮时间窗、事件上限、候选上限
- `thresholds`：duplicate / merge / agingDays / minEvidenceRefs / minEvents / queuePressure
- `missed` / `trust` / `notify`：错过补偿、自动入库（默认关）、零产出告警

`normalizeDistillConfig()` 逐字段钳制，**面板不是可信输入**；阈值全部显式落盘，不藏
magic number。DSH 适配器只做翻译：daily→`daily`、weekly→`weekly`(ISO weekdays)、
interval→`every`，任务标题 `memhub:distill:<root hash>:<name>` 作为幂等身份。

### 2. hub 不持有模型；宿主绑定模型

hub 的运行时零网络、零 API key。`model` 只是"告诉调度器用哪条路由"：

- 指定模型时，DSH 任务用 `new_once` 投递（宿主在创建时预留 Session id）；
- `agent/created` 监听器按预留 id 调 `agent.model.select({provider,model,reasoningEffort})`，
  在首步之前生效；
- 未指定/绑定失败则回退宿主默认，run 记录 `model` 字段如实标注。

跨宿主（Claude Code/Codex/cron）没有 `agent/model` API：模型由该宿主/平台决定，
skill 只读 `config.model` 作为记录，不假装能切换。

### 3. 批次身份 + 独立审核队列

每次运行有 `RUN-xxxx`（`records/distill/runs/<id>.json`），提案 frontmatter 带
`origin: distill` + `origin_id: RUN-xxxx`：

- `GET /api/inbox` 暴露 `origin/origin_id/queue`；日常收件箱 = `queue != distill`，
  「蒸馏审核」= `queue == distill`，**同一条 approve/reject 原语**，不写第二套审批；
- 「蒸馏审核」按 run 分组、高风险类型（decision/constraint/api-catalog/process）
  强制逐条、低风险组可批量 + 10% 抽样、队列 > `queuePressure` 时反压（先停止生成，
  不催审）；
- run 状态机：`planned → extracting → staged → reviewing → closed`，失败 `failed`、
  放弃 `abandoned`。`staged` 是**执行完成**（等待审核），不是 in-flight；不能因为它
  永远阻塞下一次调度。

### 4. 水位是事务边界

`finish` 才推进水位，且推进到**材料快照时间**（`window.to`），不是完成时间：

- 运行期间新产生的事件不会被吞掉；
- 失败/中断不推进，下轮安全重跑；
- 水位落 `records/extract-state.json`（与 ADR-0011 同一份），`extract done` 仍保留给
  模式 A；模式 B 不再需要单独调用，避免"两套水位"。

### 5. 触发不绑宿主

- **DSH 宿主**：`schedule` 服务对齐（启动、配置变更事件、5 分钟兜底轮询）；
  服务缺失时如实告警，配置仍保存，外部调度器可接管。
- **外部调度器**：`memhub distill due`（退出码 0/1）→ `start` → agent →
  `finish`；任何 cron/CI/workflow 平台可用。
- **工具面**：新增 `memory_distill`（MCP + DSH 工具），动作
  `status/due/start/material/curate/finish/fail/queue/config`，让没有 shell 的会话也能
  跑完整环路；hub root 不必包含 CLI。

### 6. 与既有 extract/curate 链路贯通

一次蒸馏 run 的固定顺序：

```
due → start → material → curate → (逐条 memory_propose) → finish
```

- `material` 由 `buildExtractionMaterial` 产出，受 `window.maxHours/maxEvents` 约束；
- `curate` 复用 ADR-0017 的 `analyzeCurate`，阈值来自本配置；duplicate → supersedes，
  merge → 合并稿，aging → 只提示不改正文；
- `propose` 仍走唯一写路径（pending → 人批准 → knowledge/），**模型永不 commit**；
- `finish` 同时写 run 记录与水位，`closeReviewedRuns` 在批次全部处置后把 run 置
  `closed`，零产出连续计数成为仪表盘信号。

### 7. skill 是执行手册，不是第二套实现

`skills/memory-distill/`（SKILL.md + extract-l1/merge-l2 + schema + self-check）由
DSH 宿主在运行时注册（构建时从同一份 SKILL.md 内嵌，单一事实源）。skill 只描述
"怎么判断、怎么提交"，所有状态变更都调 `memory_distill` 工具或 `memhub` CLI。

## 后果

- 面板「蒸馏」一页能看到：下次触发、上次运行、队列深度、连续零产出、整理预检、
  运行历史；保存即对齐 DSH 任务，无需重启。
- 审核从"一个收件箱"变成"即时收件箱 + 蒸馏审核"两个上下文不同的队列；高风险逐条，
  低风险批量 + 抽样，队列压力反压生成。
- 失败可重跑且不重复消费事件；`staged` 不再被误判为 in-flight。
- 模型选择是真实能力（DSH `new_once` + `agent.model.select`），但只在支持的宿主生效，
  其余宿主如实回退，不做假开关。`new_once` 的预留会话若被删除/归档，投递会失败；
  在面板重新保存一次配置即可重建任务（任务身份不变，session 重新预留）。
- 未做（future）：周/月 L2 合并自动成稿、跨 hub 汇总蒸馏、按知识类型分别设阈值、
  `autoPromote` 的遥测校准（当前默认关闭，只保留配置位）。

## 备选方案

- **全部塞进一个 prompt**：抽取与对账互相污染，失败无法重跑，弃。
- **hub 自己起 Node 定时器**：跨宿主可用但要常驻进程，且绕过宿主会话/审批边界，弃。
- **每次自动 commit**：违反"人批准才进 knowledge/"，弃。
- **把模型写进 hub 并直连 LLM**：破坏零网络与文件原生，且各宿主 key 不归 hub 管，弃。

## 8. 来源追溯与来源退役（2026-11-29 追加）

**问题**：审核者只看到 `sourceRefs`（文件/引文），看不到这条 L2 到底吸收了哪些
L1；批准后 L1 仍留在知识库里与 L2 竞争检索，形成"蒸馏了但没减负"。

**决策**：

- **提案**：`distilled_from: [KNO-...]` 记录被蒸馏的 L1（`memory_propose` /
  `memhub propose --input` 的 `distilledFrom` 字段）；核心层校验 id 存在。
- **展示**：`GET /api/distill/queue` 与 `GET /api/entries/:id` 把 id 解析成
  `{id,title,type,status,version,summary}`；审核卡片与条目详情并排显示来源状态。
- **批准退役**：`commitProposal` 把 `derived_from` 写到新条目，并默认把仍为
  `accepted` 的来源软废弃（`status=deprecated`，不删文件），账本写
  `knowledge.retired_by_distill`（含 `distilledInto`），供回退精确定位。
  面板可取消「批准时同步废弃来源」；CLI 用 `--no-retire-sources`。
- **回退**：`rollbackDistill` 只恢复由该 L2 的 ledger 链接退役的来源（不碰别的原因
  废弃的条目）；默认保留 L2，可 `--deprecate-derived` 连 L2 一起废弃。面板条目
  详情提供「恢复全部来源」「回退并废弃本条目」，API 为 `POST /api/distill/rollback`。
- **幂等**：已恢复的来源再次回退会被跳过；所有动作 append-only 记账，可审计。

**后果**：蒸馏审核从"看一段引文猜来源"变成"看明确的 L1 清单"；批准即减负，
回退可精确恢复；不改变"人批准才入库"的不变量。

## 9. 待确认状态（deferred）：参考材料，不是知识（2026-11-29 追加）

**问题**：审核只有"批准/拒绝"两态，但很多提案既不够格入库，也不该扔掉（证据不足、
需要观察、暂时不确定）。直接拒绝会丢失后续蒸馏可借鉴的上下文；直接批准会污染知识库。

**决策**：

- **三态审核**：`open`（待审）/ `deferred`（待确认）/ 批准或拒绝。deferred 不改变
  proposal 的 `candidate` 契约状态，而是在 frontmatter extra 写 `review_state: deferred`
  + `defer_reason` / `defer_until`，保持与旧宿主的格式兼容。
- **不进入核心**：deferred 提案保留在 `pending/`，但**排除**在即时收件箱、蒸馏审核队列、
  curate 计数、队列压力之外；不会被 `memory_search` 当作知识（它本来就不是 accepted）。
- **作为参考进入蒸馏**：`extract material` 增加 `deferred: [{id,type,title,summary,
  origin,reason,until,sourceRefs}]`，instruction 明确 **REFERENCE ONLY**：可用于避免
  重复/补全上下文，不得当作事实或原样重提。
- **可逆**：`memhub inbox reopen <PRO>` / `POST /api/inbox/:id/reopen` 回到待审；
  `memhub inbox defer ... --until` 可带上复核时间；所有动作记账本
  `proposal.deferred` / `proposal.reopened`。
- **入口**：面板新增「待确认」一级页签；即时收件箱（普通待审批）与蒸馏审核卡片都有
  单条「待确认」按钮，普通待审批的批量栏补齐「批量待确认 / 批量拒绝」（此前只有
  批量批准）；CLI `memhub inbox defer|reopen|list --deferred`。

**为什么不是 rejected**：rejected 是终态（文件移除，只留账本），deferred 是暂存
（文件保留，后续可再审）。**为什么不是 approved**：deferred 没有经过证据/质量闸门，
只能作参考，不能进入检索与注入。

**后果**：审核不再被迫二选一；不确定的候选有归处，且不会污染核心知识；后续蒸馏可以
借鉴但不会复用为事实。

## 10. 自动修复：当蒸馏产物不是预期数据（2026-11-29 追加）

**问题**：一批蒸馏可能"方向错了"（范围/对象/粒度不对），人工逐条拒绝只能止损，
不能把"哪里错了"变成下一轮的营养；已批准的错条目还要人工回滚。

**决策：修复请求（REP-xxxx）**

- **触发**：蒸馏审核批次头部「这批不对，触发修复」；或 CLI
  `memhub distill repair --run RUN-x --feedback "..."`；API `POST /api/distill/repair`。
- **一次触发做三件事**：
  1. 拒绝该批**剩余待审**提案（账本记 `proposal.rejected`，带 origin/originId）；
  2. 回滚该批**已批准**条目：恢复其 L1 来源并软废弃该 L2（复用 rollbackDistill）；
  3. 写 `records/distill/repairs/REP-*.json`（feedback / 被拒 / 回滚清单 / status）。
- **自动执行**：DSH 宿主监听修复请求，创建一条 60 秒后执行的**一次性** schedule 任务
  （`memhub:repair:<REP>`），新会话按修复提示词运行；没有 DSH 时 `distill due`
  在 `repairPending>0` 时返回 0，外部调度器下一轮接管。
- **修复运行**：`start` 自动带 `repairId`，run 记录 `repairOf`/`repairFeedback`；
  `material.repair` 带反馈与被拒/回滚清单；instruction 明确"这是修复运行，不要重复
  被拒标题，修正既有条目用 supersedes"。
- **事务性**：`finish` 成功才把请求置 `consumed`；`fail` 保留请求，可重试；
  修复产物仍是 pending 提案，人工批准，不自动入库。

**为什么不是"重新跑一遍普通蒸馏"**：普通重新跑不知道上一批错在哪，容易重复同样
错误；修复请求把"预期差异"变成显式输入，并先清掉错误产物，避免污染知识库。
