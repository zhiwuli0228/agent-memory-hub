# 知识分层标准（L1 / L2 / L3）

> 权威定义：记忆库里的每条知识该放在哪一层、必须带哪些字段、怎样才算合格。
> 配套执行：`memhub validate`（`validateHub`）会按本标准给出 error / warning。
> 配套流程：[03-usage/memory-construction.md](../03-usage/memory-construction.md)。

## 0. 总原则

1. **分层是成熟度，不是存放目录**。L1/L2/L3 都写在 `knowledge/` 的 Markdown 里，靠 frontmatter 的 `layer` 区分；文件仍是权威。
2. **一个条目 = 一个可检索单元**。粒度不足或过大的都要拆/并，以"检索能直接命中"为准。
3. **每层一个明确职责**：

```text
L1 原子  = 一个事实 / 约束 / 单点结论        （可独立引用）
L2 场景  = 一次任务/故障/项目的前因后果       （聚合多条 L1）
L3 核心  = 跨场景成立的原则 / 模板 / 稳定决策 （由 L2 晋升，不凭空创建）
```

4. **人工批准才落地**。L2/L3 创建与晋升一律先进 pending，批准后版本 +1。
5. **L0 不参与分层**。原始对话/工具调用留在运行时记忆，只通过 `source_refs` 指回。

---

## 1. L1 原子记忆（atomic）

### 定义

一条 L1 = 一个可独立成立、可独立引用的事实、约束、决策点、API 事实或未决问题。它是检索的基本命中单元。

### 粒度判定

| 该是 L1 | 不该是 L1 |
| --- | --- |
| "网关在连接池耗尽时返回 502" | 整篇排障全过程（→ L2） |
| "0.1.5-alpha.1 起 npm CLI 拒绝 desktop profile" | "DSH 部署规范"（→ L2/L3） |
| "决策：产品名定为 Memory Hub"（带证据） | 多条不相关结论挤一条 |

### 必填字段

```yaml
id: KNO-000017
version: 2
type: knowledge        # decision / constraint / knowledge / api-catalog / process / open-questions / runtime-base / playbooks / assets
status: accepted
title: "…"             # 一句话，能被检索直接命中
summary: "…"           # 1-3 句，L0 摘要用
scope: project         # project / domain / global / private
tags: [dsh, plugin]
source_refs: "note:abc file:x.md"   # 证据链，必须存在
# layer 可省略，缺省即 L1；显式写 layer: L1 / layer_role: atomic 亦可
```

### 正文规范

```markdown
## 结论
（第一段就是结论，检索权重最高）

## 证据 / 时间线
（可选，按需）

## 边界 / 例外
（可选）
```

### 校验

- 错误：`layer_role` 与层不符、`scenario_*` / `core_*` 字段挂在 L1 上、`layer` 非法值。
- L1 上的 `source_refs` 缺失仍走既有证据链规则（decision 必须有）。

---

## 2. L2 场景记忆（scenario）

### 定义

L2 = 一次完整的**任务 / 故障 / 项目 / 部署 / 调研**的前因后果，聚合多条 L1，是"这段经历"的档案。读者打开 L2 能复原当时发生了什么、怎么处理的、结论是什么。

### 何时建

- 同一组 L1 属于同一个事件（一次排障、一次发布、一次调研）；
- 需要把零散结论串成一条可复述的经历；
- 事后复盘要沉淀"为什么当时那样处理"。

### 必填字段

```yaml
layer: L2
layer_role: scenario
scenario_trigger: "网关持续 502，监控告警"      # 触发条件：什么情境下会用到这段经验
scenario_context: "生产 API 网关 / 连接池 / 流量峰值"  # 上下文：环境、约束、前置条件
scenario_outcome: "连接池耗尽，扩容 + 限流后恢复"      # 结论：最终发生了什么、怎么解决
scenario_refs: "KNO-000012 KNO-000018"          # 关联原子，至少 1 条，必须存在
source_refs: "session:xxx"                       # 证据链
```

### 正文规范（建议结构）

```markdown
## 场景
（一句话背景）

## 时间线
（按时间的事件序列，可链到 L1）

## 关联原子
- KNO-000012 …
- KNO-000018 …

## 结论
（与 scenario_outcome 一致）

## 教训
（如果这次经历有可复用教训，这里是为 L3 准备的素材）
```

### 判定

| 该是 L2 | 不该是 L2 |
| --- | --- |
| 一次故障的完整排障链 | 单条事实（→ L1） |
| 一次发布/迁移全过程 | "某原则适用于所有项目"（→ L3） |
| 一个项目的调研与结论 | 还没发生、只是想法（→ pending open-questions） |

### 校验

- 错误：`scenario_*` 字段出现在非 L2；`scenario_refs` 指向不存在的 id。
- 警告：L2 无 `scenario_refs`；缺 `scenario_trigger/context/outcome`（旧迁移条目常见，需补齐）。

---

## 3. L3 核心记忆（core）

### 定义

L3 = 跨多个场景仍然成立、值得长期遵守的**原则 / 模板 / 稳定决策**。它是组织级或项目级的"宪法条款"，不随单次事件改变。

### 晋升规则（强制）

满足其一才允许创建（API 层已拒绝，`POST /api/core`）：

- **至少 2 个 L2 场景**（`derived_from` 里 ≥2 条 L2）；
- 或 **至少 3 条重复证据**（L1/L2 均可，`refs.length >= 3`）。

不足一律不能升 L3，避免把单次经验误当原则。

### 必填字段

```yaml
layer: L3
layer_role: core
core_principle: "故障处理先隔离爆炸半径，再定位根因"   # 一句话原则
core_applies_to: "线上故障 / API 网关 / 生产环境"       # 适用范围
derived_from: "SCN-000001 SCN-000003"                 # 来源场景/证据，必须存在
source_refs: "…"
```

### 正文规范（建议结构）

```markdown
## 原则
（一句话，与 core_principle 一致）

## 适用范围
（什么情境适用）

## 例外
（什么情境不适用 / 何时需要人工复核）

## 来源场景
- SCN-000001 …
- SCN-000003 …
```

### 判定

| 该是 L3 | 不该是 L3 |
| --- | --- |
| "发布验证要看过 provenance + 轮询 npm"（≥2 次场景印证） | 单次部署的经验（→ L2） |
| 团队级稳定决策 / 模板 | 某版本的具体行为（→ L1 runtime-base） |
| 跨项目原则 | 一次性的环境事实 |

### 校验

- 错误：`core_*` / `derived_from` 出现在非 L3；`derived_from` 指向不存在的 id。
- 警告：L3 无 `derived_from`；缺 `core_principle`。

---

## 4. 层级对照表

| | L1 原子 | L2 场景 | L3 核心 |
| --- | --- | --- | --- |
| 本质 | 事实/结论 | 经历档案 | 原则/模板 |
| 聚合 | 无 | 多条 L1 | ≥2 L2 或 ≥3 证据 |
| 必填 extras | （无） | trigger/context/outcome/refs | principle/applies_to/derived_from |
| 创建 | 默认 | 批量/单条组织 → pending | 晋升 → pending |
| 面板页 | 记忆库 | 场景 | 核心 |
| 检索 | 全部命中 | 命中 + 场景视图 | 命中 + 核心视图 |
| 版本 | 修改 +1 | 修改 +1 | 修改 +1 |
| 废弃 | 软删除 | 软删除 | 软删除 |
| 同步 | 中心/个人仓 | 中心/个人仓 | 中心/个人仓 |

---

## 5. 治理与校验

### `memhub validate`（validateHub）语义

- **error** = 硬伤，必须修：层/角色矛盾、字段挂错层、引用悬空、未知层值。
- **warning** = 不符合标准但可运行：L2 无 refs / 缺三要素、L3 无 derived / 缺原则。
- 目标：**errors 清零是提交门槛；warnings 清零是治理目标**。

### 现状盘口（本库 100 条）

```text
errors: 0
warnings:
  L3 core has no derived_from                23
  L3 core is missing core_principle          23
  L2 scenario has no scenario_refs           12
  L2 scenario is missing trigger/context     12
```

补齐顺序建议：L2 先绑 L1（`场景 → 绑定 L1 原子`）→ 补触发/上下文/结论 → L3 补 `derived_from` 与 `core_principle`（从它的来源 L2 生成）。

### 治理节奏

- 每次新建/审核时对照本页判定表；
- 每季度跑一次 `memhub validate`，把 warnings 视作待办；
- L3 只增不减：降级（L3→L2）必须人工提案并说明理由。

---

## 6. 可直接复制的模板

### L1

```markdown
---
id: KNO-000001
version: 1
type: knowledge
status: accepted
title: "…"
summary: "…"
scope: project
tags: []
source_refs: "note:…"
---
## 结论
…
```

### L2

```markdown
---
id: SCN-000001
version: 1
type: knowledge
status: accepted
title: "…"
summary: "…"
scope: project
tags: []
source_refs: "session:…"
layer: L2
layer_role: scenario
scenario_trigger: "…"
scenario_context: "…"
scenario_outcome: "…"
scenario_refs: "KNO-000001 KNO-000002"
---
## 场景
## 时间线
## 关联原子
## 结论
## 教训
```

### L3

```markdown
---
id: DEC-000001
version: 1
type: decision
status: accepted
title: "…"
summary: "…"
scope: global
tags: []
source_refs: "…"
layer: L3
layer_role: core
core_principle: "…"
core_applies_to: "…"
derived_from: "SCN-000001 SCN-000002"
---
## 原则
## 适用范围
## 例外
## 来源场景
```

相关文档：

- [knowledge-types.md](knowledge-types.md) — type 枚举与使用规则（L1/L2/L3 与 type 正交）；
- [scope-rules.md](scope-rules.md) — project/domain/global/private 归属；
- [source-ref-rules.md](source-ref-rules.md) — 证据链要求；
- [03-usage/memory-layers.md](../03-usage/memory-layers.md) — 分层字段与本地优先；
- [03-usage/memory-construction.md](../03-usage/memory-construction.md) — 从会话到 L3 的构建流程。
