---
name: memory-distill
description: 定时/批量把会话与事件流蒸馏成可复用的长期记忆提案（进「蒸馏审核」独立队列，人工批准后入库）。当需要执行一轮记忆萃取、补跑错过的蒸馏、或调试萃取质量时使用。不用于单条即时记录的随手提交（那用 memory_propose / memhub inbox）。
---

# memory-distill — 记忆蒸馏萃取

把「一段时间里发生的事」压缩成「以后还用得上的知识」，产出**提案**交给人工审核。
本 skill 只负责推理与提交，**绝不直接写 `knowledge/`**——入库必须经过人工批准。

## 何时使用

- 定时调度到期，需要执行一轮蒸馏（`memhub distill due` 退出码 0）
- 用户要求「补跑错过的萃取」「把最近的会话整理成记忆」
- 需要排查萃取质量（连续零产出、提案全被拒、证据不足）

## 何时不要使用

- 用户只是说了一句值得记的话 → 直接 `memory_propose`，别跑整轮蒸馏
- 需要立即落库且已有明确结论 → 走即时收件箱审批
- 没有新增事件（`distill due` 退出码 1）→ 不要空跑，说明原因即可

## 核心约束（来自调研，逐条都是硬要求）

1. **一条一结论、句句自含**：每条提案只讲一件事；脱离上下文也能读懂（前提→对象→结论→代价）。
2. **必须带证据**：每条的 `sourceRefs` 至少一条，且**引用原文片段（≤200 字）**。机器能校验的只有引文，没有引文的提案视为幻觉。
3. **负向清单优先**：不抽「可从代码/文档推导的」「一次性的临时状态」「敏感信息」「没有证据的推测」「已存在的条目」。
4. **去环境细节**：具体参数→占位符，per-env 细节→单独章节。
5. **类型决定审核等级**：`decision`/`constraint`/`api-catalog` 逐条审批；其余可批量。
6. **分层明确**：单条原子事实默认 L1；由多条 L1 归纳出的场景/流程用 `layer: "L2"`；跨场景的原则/模板用 `layer: "L3"`。`memory_propose` 的 `layer` 参数会在批准后保留，不填则按 L1 归档。
7. **合并优先（防记忆膨胀）**：`curate.entryMerges` / `material.entryMergeGroups` 给出相似已入库组时，**先**每组产出一条精炼合并稿，`distilledFrom` 列出该组全部 id；人工批准后这些来源自动软废弃进回收站。结论不同或只是同主题的条目不要硬合。
8. **不重复提交**：对照既有条目、`pendingTitles`、`recentRejected` 与 `deferred`（仅参考）先查重；同标题用 `supersedes`，不得原样重提。
9. **水位只在提交成功后推进**：中途失败不要 `distill run finish`，宁可重跑。

## 质量门（v2，提交前逐条过）

> 这一节比“正面清单”更重要：坏记忆的代价远高于漏掉好记忆。任一条不过 → 丢弃该候选，不要硬提。

| 门 | 不合格示例 | 处置 |
| --- | --- | --- |
| **证据** | 只有“见文档”“已修复”，没有 `note:` 原文 | 丢弃 |
| **去重** | 标题与 `entries`/`pendingTitles`/`recentRejected` 同义 | 跳过；修订用 `supersedes` |
| **价值** | 从函数签名/README 一眼可推 | 丢弃 |
| **形态** | “某组件有几个坑”“注意配置正确性”这类清单/废话 | 丢弃，除非能说出共同根因或边界 |
| **增量** | 只是把几条 L1 拼起来，没有共性/边界/失效条件 | 不合并，保留原 L1 |
| **过程** | “任务回写：我先试了 X 再试了 Y” | 丢弃（除非失败本身可复用） |
| **数量** | 为凑满 maxCandidates 而提交 | 0 条合法，如实汇报 |

**允许并鼓励零产出**：材料里没有合格候选时，提交 0 条并说明“本轮无新增知识”，不要用泛化总结填空。


## 面板配置（由 `memory_distill config` 读取，不要自己猜默认值）

| 字段 | 含义 | 对执行的影响 |
| --- | --- | --- |
| `schedule` | daily / weekly / interval + 时区 | 何时由 DSH schedule 唤醒；hub 只存配置 |
| `model` | `{provider, model, reasoningEffort?}` | DSH 在 `new_once` 会话首步前绑定；为空则用宿主默认 |
| `scope.destination` | `project` / `domain` | domain 时提案带 `team=<domainId>`；两者都仍需人工批准 |
| `scope.types` / `includeTags` / `excludeTags` | 抽取范围 | 空 types = 全部；标签用于过滤材料与自检 |
| `window.maxHours/maxEvents` | 单轮材料上限 | `material` 已按此截断，`truncated` 为 true 时不要声称覆盖全量 |
| `batch.maxCandidates` | 单轮候选上限 | 硬上限，超过就丢弃而不是硬提 |
| `thresholds.duplicateSimilarity/mergeSimilarity` | 查重/合并阈值 | 决定 `supersedes` 还是合并稿 |
| `thresholds.agingDays` | 老化复审窗口 | curate 的 aging 列表 |
| `thresholds.minEvidenceRefs` | 每条最少证据数 | 不够 → 丢弃 |
| `thresholds.minEvents` | 安静窗口下限 | 新增事件不足时 `due=false`，不空跑 |
| `thresholds.queuePressure` | 审核积压阈值 | 队列达到即停止生成 |

**模型由宿主绑定，不是 hub 调用**：hub 不持有 API key，也不发模型请求；`model` 只是告诉 DSH schedule 在创建蒸馏会话时选哪条路由。

## 运行通道（先选一条）

| 通道 | 适用 | 调用 |
| --- | --- | --- |
| **`memory_distill` 工具**（首选） | DSH / MCP 会话；不需要 shell、不假设 `memhub` 在 PATH | `memory_distill({ action: "due" \| "start" \| "material" \| "curate" \| "finish" \| "fail" \| "status" \| "queue" \| "config" })` |
| **`memhub` CLI** | 外部调度器（multica / cron / CI / workflow 平台）或无工具面的宿主 | `memhub distill ...` / `memhub extract ...` / `memhub curate` / `memhub propose --input` |
| **平台 prompt** | 平台只能注入一段 instruction、不能挂 skill/MCP | `memhub distill prompt` 生成自包含任务提示（配置已烘焙） |

下文以工具动作为主；CLI 的等价子命令写在括号里。**不要**把 `<hub>` 当成代码仓——`memhub` 是包的 bin，不是 hub 根目录下的脚本。

### 非 DSH 平台（multica / cron / CI）怎么跑

DSH 只提供三件专属能力：schedule 触发、模型绑定（`agent.model.select`）、skill 注册。
离开 DSH 后：

1. **触发**：用平台自己的 cron/定时器。每次触发先跑 `memhub distill due`（退出码 0 才继续），或直接注入 `memhub distill prompt` 的输出。
2. **模型**：平台提供；`config.model` 只作为运行记录（DSH 才绑定），不要因为没有 DSH 就空跑。
3. **skill**：平台支持 skill 目录就挂载本文件；不支持就把 `memhub distill prompt` 的文本作为任务 instruction（它已包含核心规则）。
4. **工具**：优先注册 `memhub mcp --root <hub>`（stdio），agent 用 `memory_distill` / `memory_propose`；没有 MCP 时用 CLI（第 4 步的 `memhub propose --input` 写 pending）。
5. **审批**：仍然是人在面板 127.0.0.1:7777「蒸馏审核」或 `memhub inbox approve`；平台 agent 绝不能批准。
6. 若同一台机器也装了 DSH 宿主，设 `distillSchedule: false`，避免 DSH 与平台双触发。

## 修复运行（repair）：上一批不是预期数据

当审核者点「这批不对，触发修复」（或 `memhub distill repair --run RUN-x --feedback "..."`），
系统会拒绝该批剩余提案、回滚已批准条目、并创建 `REP-xxxx` 修复请求。下一次运行：

1. `start` 会自动带上 `repairId`（也可显式传），run 记录 `repairOf` + `repairFeedback`；
2. `material.repair` 给出反馈、被拒标题、回滚清单；
3. 按反馈修正，**不要重复被拒标题/结论**；修正既有条目用 `supersedes`；
4. `finish` 成功后才把修复请求标记 `consumed`；失败用 `fail`，请求保留可重试。

修复产物仍是普通提案，进「蒸馏审核」，人工批准；不会自动入库。

## 执行流程

### 第 0 步：判断该不该跑

```
memory_distill({ action: "due" })
# due=false → 把 reasons 原样转告用户并结束；不要空跑
```

（CLI：`memhub distill due --root <hub>`，退出码 0 = 该跑，1 = 不跑。）

拒绝执行的情况：`queueDepth >= thresholds.queuePressure`（审核积压）、`inflight` 非空（已有批次在跑）、`enabled=false`、`newEventCount < thresholds.minEvents`（安静窗口）。**例外**：`repairPending > 0` 时即使调度关闭也应处理修复请求（`due=true`）。

### 第 1 步：读配置，开一个 run

先读配置，模型/范围/阈值以它为准（面板保存的就是同一份）：

```
memory_distill({ action: "config" })
```

批次身份是「蒸馏审核」独立队列的锚点，先开再干活：

```
memory_distill({ action: "start", trigger: "schedule" })
# 返回 run.id（RUN-xxxx）；同一 runId 重复 start 幂等（resumed:true）
```

（CLI：`memhub distill run start --run-id "$RUN_ID" --trigger schedule --meta '{"model":"..."}'`。）

### 第 2 步：取材料 + 整理预检

```
memory_distill({ action: "material" })
```

产出 JSON：`ledgerEvents`（增量事件，已按 `window.maxHours/maxEvents` 截断）、`entries`（已入库条目）、`pendingTitles`（待审标题）、`deferred`（待确认提案，**仅参考**）、`since`、`now`、`instruction`（含 scope/阈值/模型）。
**这一步是只读的**，同一窗口重复取应当一致（除 `now`）。

`deferred` 是「待确认」的参考材料：它不是 accepted 知识，不能当事实写进新提案，也不要把它的标题/结论原样再提一次；可以用它避免重复、补全上下文。审核时点「待确认」会把它留在待确认页，不进入核心知识。

CLI 等价：`memhub extract material --root <hub>`（外部调度器用）。

```
memory_distill({ action: "curate" })
```

先看 `entryMerges`（相似已入库组）→ `duplicates` / `merges` / `aging`：合并组先产出合并稿；重复项走 `supersedes`，老化项只提示（不要顺手改正文）。CLI 等价：`memhub curate`（会把报告落到 `reports/`）。

### 第 3 步：蒸馏（两遍，先合并后事件）

**Pass A：合并组优先（防膨胀）**
- 对 `material.entryMergeGroups`（或 `curate.entryMerges`）每组写一条精炼合并稿，`distilledFrom` 列出该组全部 id；没有增量/结论冲突就跳过并在汇报里说明。
- 合并稿必须写出 L1 各自说不出的东西（共同根因/适用边界/失效条件），不能只是拼接。

**Pass B：事件抽取**
- 遍历 `ledgerEvents`，找出**产生了可复用结论**的事件（决策、踩坑修复、流程确立、配置约定）；先避开 `entryMergeGroups` 已覆盖的来源。
- 对每条候选，先查 `entries` / `pendingTitles` / `recentRejected` 是否已有 → 有则跳过或走 `supersedes`。
- 为每条候选收集证据：事件 id + 原文片段（≤200 字）；没有原文证据不提交。
- 按类型学打标（`decision` / `constraint` / `knowledge` / `process` / `api-catalog` / `playbooks` / `assets`）。
- 遵守 `config.scope`：`types` 为空=全部类型；`includeTags` / `excludeTags` 过滤；`destination=domain` 时提案带 `team=<domainId>`，否则落当前 project。
- 逐条过 `checklists/self-check.md` 与上面的「质量门」；不合格直接丢弃，不要硬提。

单轮候选数受 `config.batch.maxCandidates` 限制（默认 30）。**宁少勿滥**：审核疲劳的实证阈值是 20 条后开始盲批；0 条是合法结果。

### 第 4 步：提交提案

**通过 MCP / DSH 的 `memory_propose` 提交；没有 MCP 时用 CLI `memhub propose --input proposals.json`**（只写 pending，绝不入库）。每条一次，必须带批次标识与证据：

```
memory_propose({
  type: "decision" | "constraint" | "knowledge" | "process" | "api-catalog" | "playbooks" | "assets",
  title: "...",            // 一句话结论
  summary: "...",          // 自包含摘要（含前提）
  body: "...",             // 展开：结论 / 依据 / 适用范围 / 代价
  sourceRefs: ["note: <原文片段 ≤200 字>"],  // 至少 config.thresholds.minEvidenceRefs 条
  origin: "distill",       // ★ 必填
  originId: "<RUN_ID>",    // ★ 必填
  distilledFrom: ["KNO-xxxxxx", "..."],  // 被蒸馏的 L1 条目（可选，但强烈建议）
  // destination=domain 时：
  team: "<domainId>"
})
```

`distilledFrom` 是「这条 L2 吸收了哪些 L1」的机器可读来源：审核面板会列出这些条目的
标题/状态；批准时默认把它们**软废弃**（status=deprecated，文件保留，可回退），并在
账本写 `knowledge.retired_by_distill` 链接。审核者可以取消「批准时同步废弃来源」；
回退用面板条目详情的「恢复全部来源」或 `memhub distill rollback --derived <KNO>`。
只把真正被合并进结论的条目录入 `distilledFrom`，不要把无关条目塞进来。

CLI 等价（`--input` 文件可以是单个对象、数组或 `{"proposals":[...]}`）：

```json
[{
  "type": "knowledge",
  "title": "...",
  "summary": "...",
  "body": "...",
  "sourceRefs": ["note: <原文片段 ≤200 字>"],
  "origin": "distill",
  "originId": "RUN-xxxx",
  "distilledFrom": ["KNO-xxxxxx"]
}]
```

```bash
memhub propose --root <hub> --input proposals.json
```

`origin` 决定进哪个队列：缺失或不是 `"distill"` → 日常收件箱；`originId` 决定批次分组：缺失 → 核心**拒绝**（避免产生无法按批审核/回滚的 `(no-run)` 孤儿）。这是最常见的接线错误。

若目标是修订既有条目而非新增，加 `supersedes: ["KNO-xxxxxx"]`，批准时会升版本而不是分裂成孪生条目。

### 第 5 步：收尾

**只有全部候选处理完毕后**才 finish。`finish` 会同时把「已消费事件」水位推进到本轮材料快照时间——不要另外再调用 `extract done`：

```
memory_distill({
  action: "finish",
  runId: RUN_ID,
  counts: { candidates: N, proposed: M, rejected: K }
})
```

失败则记录，不要 finish（失败不推进水位，下轮可安全重跑）：

```
memory_distill({ action: "fail", runId: RUN_ID, error: "<失败原因>" })
```

CLI 等价：`memhub distill run start --run-id ID`、`memhub distill run finish --run-id ID --counts '{...}'`、`memhub distill run fail --run-id ID --error "..."`。

### 第 6 步：向用户汇报

固定格式，短：

```
本轮蒸馏：扫描 N 个事件 → 产出 M 条提案（逐条审批 K 条）
来源：D 条 L1 被标记为 distilledFrom（批准后默认退役，可回退）
人工审核入口：面板「蒸馏审核」批次 <RUN_ID>
证据示例：<一条提案的引文>
```

**不要**替用户批准。批准只能由人在面板或 `memhub inbox approve` 完成。

## 质量自检（提交前必过）

见 `checklists/self-check.md`。任一条不过就丢弃该候选。

## 常见失败模式

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 连续零产出 | 窗口内没有值得记的事，或提示词把标准定太高 | 如实汇报「本轮无新增知识」，不要编造 |
| 提案全被拒 | 抽取太细碎、缺证据、与既有重复 | 看拒绝原因，调 prompt 而不是凑数 |
| 审核队列积压 | 生成速度 > 审核速度 | 降频率/缩窗口，不要催人 |
| 提案进了日常收件箱 | 漏传 `origin`/`originId` | 撤回重提，检查接线 |

## 资源

- `prompt/extract-l1.md` — L1 抽取提示词（事件 → 原子条目）
- `prompt/merge-l2.md` — L2 合并提示词（条目 → 更高层洞察，可选）
- `schema/proposal.schema.json` — 提案输出结构
- `checklists/self-check.md` — 提交前自检清单
