# 记忆蒸馏萃取：业界最优实践调研报告（综合）

> 日期：2026-11-29　范围：LLM agent 长期记忆的**写路径**（触发 → 取材 → 抽取 → 对账 → 提交 → 调度）
> 方法：一手论文/官方文档优先；两份全文调研共 200+ 来源，本文只做综合与设计映射。
> 全文：[research-distill-frameworks.md](research-distill-frameworks.md)（架构/算法，113 源）、
> [research-distill-practice.md](research-distill-practice.md)（生产实践/Prompt，94 源）。
> 落地：[ADR-0031](../01-architecture/decisions/ADR-0031-scheduled-distillation.md)、
> [design-distill-2026-11-29.md](design-distill-2026-11-29.md)。

---

## 0. 一句话结论

**定时蒸馏的价值不在"记得更多"，而在"不阻塞对话地把对话整理成可审核的结论"**——
它的可证明收益是成本/延迟与一致性，不是准确率；准确率上限由"抽取后是否与旧结论
对账、是否可追溯到原文、是否有人把关"决定，而不是由模型大小决定。

## 1. 五个决策维度（所有系统都在回答同样五个问题）

| 决策 | 问题 | 业界最优实践 | 本项目落点 |
| --- | --- | --- | --- |
| **T 触发** | 何时跑？ | 阈值 + 周期双条件；空闲/压缩后触发；纯定时会空转或滞后 | `schedule` + `minEvents` 安静窗口 + `queuePressure` 反压 |
| **M 取材** | "新增"如何界定？ | 水位（watermark）+ 事件 id 去重；窗口有上界 | `records/extract-state.json`，`window.maxHours/maxEvents` 截断 |
| **E 抽取** | 抽成什么粒度？ | 原子事实/一条一结论；自包含摘要；负向清单优先 | skill 的 extract-l1 + self-check；`summary` 含前提 |
| **R 对账** | 新旧什么关系？ | ADD / supersede / merge / NOOP；失效优于删除；时间双轴 | `duplicate`→supersedes、`merge`→合并稿、`aging` 只提示；`expires_at`/`last_verified` |
| **C 提交** | 谁写、失败怎么办？ | 待审队列；幂等；预算耗尽不推进水位 | pending → 人批准 → knowledge/；`finish` 才推水位 |

## 2. 十条被多来源反复验证的结论

1. **热路径只捕获，冷路径重写。** Mem0 把摘要放异步模块避免响应延迟；LangMem 明确
   hot path 的延迟代价；Letta 把记忆管理整体异步化。分界线是"是否阻塞用户可见响应"。
2. **主 agent 不应拥有权威记忆写权限。** MemGPT 的 self-editing 被 Letta 反转：
   primary agent 不挂编辑工具，写工具只给后台 agent；理由是增量写入会让记忆
   "messy and disorganized"。与我们"模型只能 propose、人批准才入库"同向。
3. **触发要"阈值 + 周期"双条件。** Generative Agents 用重要性累加 >150（约每天
   2–3 次）；Letta 用 N 个完成步骤/上下文压缩。纯定时既会空转也会滞后。
4. **抽取与对账必须分两阶段。** 塞进一个 prompt 会让模型在"多任务"上失败；
   Mem0 两阶段（抽候选 → 与相似旧记忆比对）是主流；v3 为延迟退回 ADD-only，
   代价是只增不减、冲突推给检索。
5. **失效而非删除，且要双时间。** Zep/Graphiti 用 `t_valid/t_invalid` 四个时间戳，
   矛盾时把旧边置 invalid；"invalidated — not deleted"。文件 frontmatter 足够表达。
6. **溯源必须指向原始 episode，不能指向上一版摘要。** Graphiti 强调"every derived
   fact traces back here"；引用链一旦指向摘要就会二次失真。
7. **去重 = top-k 召回 + 同实体/同类型约束 + 判定。** Mem0 用 top-10 相似记忆；
   Zep 只在同一实体对之间去重；阈值不可跨系统移植，必须用真实语料标定。
8. **遗忘是降权/强化，不是自动删除。** MemoryBank 的"遗忘曲线"实际是强化
   （被回忆 → S+1、t 清零）；把它当 TTL 自动清理会用错。
9. **人审瓶颈靠分级，不靠全自动。** 行为塑造型（decision/constraint/process）
   逐条审，知识型批量审，低风险带 TTL 自动入库；经验阈值：20+ 条后开始盲批，
   队列约 50 条质量劣化。
10. **基准测的是系统整体，不是蒸馏质量。** LoCoMo/LongMemEval/MemoryAgentBench
    都是端到端；可用的代理指标是 `precision@review`、`citation_coverage`、
    `dedup_rate`、`cost_per_approved`、`supersede_rate`、`reuse_rate`。

## 3. 最反直觉 / 最有争议的三点（决定了我们的取舍）

1. **"全上下文"在短对话上几乎打平甚至赢过专用记忆系统。** Zep 论文自己的 DMR 表：
   gpt-4-turbo 全对话 94.4% > MemGPT 93.4%；作者注明对话只有 60 条、能塞进上下文。
   → **蒸馏的收益主要是成本与延迟**；不要用"提升准确率"做营销。
2. **Letta 把 self-editing 从主 agent 手里拿走了。** 同一个团队两年后认为主 agent
   编辑记忆更慢、更不可靠。→ 我们的模型只 propose 是对的，但**蒸馏 agent 也不能
   自批**；它只是"另一个 agent"，不是审批者。
3. **可追溯 ≠ 正确。** Generative Agents 的反思带引用指针，但论文错误分析里最常见的
   失败仍是"fabricated embellishments"。→ 人审必须看"原文 vs 结论"的并排 diff，
   而不是看到有 `sourceRefs` 就放行。

## 4. 可直接抄的三个机制

1. **Cognee 的 covered 水位语义**：批次完成 + 结果发布才 mark covered；预算耗尽
   不 mark，下轮重做。→ 我们的 `finish`（提交成功才推水位）+ `fail`（不推）。
2. **Honcho 的 dream 五件套**：阈值 + 冷却 + 空闲定时器 + 无并发/无重复 pending +
   手动触发仍去重。→ `minEvents` + `missed.concurrency=forbid` + `start` 幂等 +
   `queuePressure`。
3. **Supermemory 的推断队列**：`parentCount` 排序、50 条上限、approve/decline/undo。
   → 「蒸馏审核」按批次分组、高风险逐条、低风险批量 + 抽样、队列反压。

## 5. 明确不抄的做法

1. **抽取期原地 UPDATE/DELETE 真源**：不可恢复，违反"文件是权威/人批准才入库"；
   Mem0 v3 自己也退了。
2. **后台模型自审代替人审**：只增加成本，不增加可追溯性；违反不变量 2。
3. **无 pin/白名单的全库自动整理**：Hermes Curator 自承分不清手写与自动生成；
   Anthropic 的 wiki 曾膨胀到语料 1.77×（"effectively abstracted nothing"）。

## 6. 对本项目的设计含义（已落地）

| 设计点 | 采用 | 理由 |
| --- | --- | --- |
| 触发 | DSH `schedule` 对齐 + 外部 `distill due` + 工具面 | 零常驻进程，跨宿主不锁死 |
| 模型 | 配置在 hub、绑定在宿主（`agent.model.select`） | hub 零网络/零 key；不支持的宿主如实回退 |
| 范围 | `destination` + `types` + tags | 作用域是权限边界；project→domain 必须走提案 |
| 阈值 | 6 个显式配置 + 配置钳制 | 不藏 magic number；面板可解释 |
| 对账 | curate 的 duplicate/merge/aging | 复用 ADR-0017，不另写一套 |
| 提交 | 独立 `origin=distill` 队列、同一 approve 原语 | 审核上下文不同，但审批代码只有一套 |
| 水位 | `finish` 推、`fail` 不推；`staged` 不算 in-flight | 事务边界，重跑安全 |

## 7. 未解问题（下一步）

1. **蒸馏质量的可度量基线**：需要 30–50 条金标（提案精确率、冗余率、过期率、
   冲突检出率、幂等率），当前只有零产出/队列深度等运营指标。
2. **L2 合并的自动化边界**：多条 L1 → 一条洞察，什么时候值得做、证据门槛多少，
   现有 skill 只给了"≥2 条证据"的原则。
3. **autoPromote 的校准**：默认关闭；若开启，低风险类型的误放率没有实测数据。
4. **跨 hub 汇总蒸馏**：多个项目 hub → 团队域/global 的批量晋升，当前仅有单 hub。
5. **模型选择的效果/成本曲线**：便宜模型抽取 + 强模型裁决是业界默认，但本地
   模型目录与成本遥测还没接到面板。

## 8. 证据分级说明

- 本文结论均可在两份全文调研中定位到来源；厂商文档与论文标一手，
  二手转述只用于"批评性分析"。
- 所有"建议默认值"（0.72/0.32/90 天/30 条/50 条等）是**工程判断 + 真实库标定**，
  不是厂商实测；上线后应继续用 golden set / 账本指标校准。
- 未能一手验证的点（Letta block 上限、OpenAI dreaming 指标、Mem0 batch 上限等）
  在两份全文中单列"未验证"。
