# 记忆构建流程（L1 → L2 → L3）

> 用途：把一次会话/任务中的信息，变成可检索、可审核、可同步的长期记忆。
> 本地优先：构建、检索、审核都在本地 hub 完成，远程只是补充。
>
> **分层定义、必填字段与合格判定见 [05-domain/layer-standard.md](../05-domain/layer-standard.md)**（权威标准，`memhub validate` 按它校验）。

## 1. 总览

```text
L0 原始对话/工具调用
  │ 不写 Markdown，只在 source_refs 留来源
  ▼
L1 原子记忆
  │ 一条一个事实/约束/单点结论
  ▼
L2 场景记忆
  │ 多条 L1 聚合成一个项目/故障/任务场景
  ▼
L3 核心记忆
  │ 原则、模板、稳定决策
  ▼
Git 个人仓 / 中心仓
```

- **L0**：腾讯 Memory Hub / 本地运行时保存，不进入 Git。
- **L1**：当前 `knowledge/` 的主体；默认层。
- **L2**：场景对象，必须关联 L1。
- **L3**：必须由 L2/重复证据晋升，不能凭空创建。

## 2. L1 原子记忆

### 来源

- 自动蒸馏：`memory_distill` 产出的 pending；
- 单条提交：`memory_propose`（MCP/DSH）或 `memhub propose --input`；
- 面板提案/导入。

### 规则

- 一条只表达一个事实、约束或结论；
- 必须带 `sourceRefs`；
- 进入 `pending/`，人工批准后才写入 `knowledge/`；
- 默认 `layer: L1`、`layer_role: atomic`。

### 操作

面板「记忆库」→ 待审核 → 批准/待确认/拒绝；
或：

```bash
memhub inbox approve PRO-xxxx --root <hub>
```

## 3. L2 场景记忆

### 什么时候创建

当多条 L1 属于同一个：

- 项目；
- 故障/排障；
- 任务；
- 环境/部署流程；
- 可复用的决策上下文。

### 面板创建

1. 「记忆库」勾选 **至少 2 条 L1**；
2. 点「从选中 L1 组织 L2 场景」；
3. 填写标题、摘要、正文、触发条件、上下文、结论；
4. 提交 → 生成 pending；
5. 批准后成为 L2 场景。

也可以打开任意 L1 详情，点「组织为 L2 场景」，以当前条目为第一个关联。

### 绑定关联原子

L2 场景可以没有关联原子，但此时只能看正文，不能形成血缘。建议：

1. 顶部「场景」→ 打开 L2 卡片；
2. 详情在当前卡片下方展开；
3. 点「绑定 L1 原子」；
4. 勾选相关 L1，保存；
5. 之后点关联原子行可查看 L1 正文。

### 场景字段

frontmatter：

```yaml
layer: L2
layer_role: scenario
scenario_trigger: "网关持续 502"
scenario_context: "生产 API 网关 / 连接池"
scenario_outcome: "连接池耗尽"
scenario_refs: "KNO-000012 KNO-000018"
```

正文建议：

```markdown
## 场景
## 时间线
## 关联原子
## 结论
## 教训
```

## 4. L3 核心记忆

### 晋升规则

必须满足其一：

- 至少 **2 个 L2 场景**；
- 至少 **3 条重复证据**（L1/L2 的 refs）。

不足时 API 会拒绝，避免把单次经验误升为原则。

### 操作

1. 顶部「核心」页可独立查看所有 L3 核心；
2. 打开 L2 详情；
3. 点「晋升为 L3 核心」；
4. 填写标题、摘要、正文、核心原则、适用范围、来源 refs；
5. 提交 → pending；
6. 批准后成为 L3；核心页只显示 L3，与场景/原子视图隔离。

### 核心字段

```yaml
layer: L3
layer_role: core
core_principle: "故障处理先隔离爆炸半径，再定位根因"
core_applies_to: "线上故障 / 网关"
derived_from: "SCN-000001 SCN-000003"
```

## 5. 审核与版本

- 任何 L2/L3 创建都是 pending，不会直接入库；
- 批准走 `commitKnowledge`：版本 +1、旧版本进 `history/`、写账本；
- 条目修改/切换层也会升版本；
- 记录可回滚到历史版本（文件是权威）。

## 6. 本地与远程

```text
本地 hub = 缓存/工作副本
  ├─ 检索、审批、编辑：只读本地，离线可用
  ├─ 自动同步：pull-only 补充中心/个人仓
  └─ push：显式人工操作
```

- L0 不写 Git；
- L1/L2/L3 的 Markdown 才进入 Git；
- 远程失败不阻塞本地构建和检索；
- 远程拉取后，条目才进入本地索引。

## 7. 推荐日常闭环

```text
会话结束
  → memory_propose / distill 产出 L1 候选
  → 面板审核批准
  → 多条 L1 → 组织 L2 场景
  → 绑定 L1 关联
  → 满足规则后晋升 L3
  → 场景/核心审核
  → 中心仓 push（管理员合并）
```

相关文档：

- [memory-layers.md](memory-layers.md) — 分层字段与本地优先；
- [remote-registry.md](remote-registry.md) — 远程仓库/凭据/自动同步；
- [remote-access.md](remote-access.md) — 其他机器接入中心仓。

