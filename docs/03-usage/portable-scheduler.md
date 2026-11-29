# 定时蒸馏的可移植接入：multica / cron / CI（不依赖 DSH）

> 2026-11-29。回答一个真实问题：**定时蒸馏是不是绑死 DSH？**
> 结论：**核心、MCP、CLI、skill 都不依赖 DSH；只有"宿主触发 + 模型绑定 + skill 注册"是 DSH 专属**。
> 任何能给模型 + 定时器 + 一条命令/一个 MCP 的平台都能跑同一套蒸馏。
> 背景：[ADR-0031](../01-architecture/decisions/ADR-0031-scheduled-distillation.md)、[scheduled-extraction.md](scheduled-extraction.md)。

---

## 1. 依赖分层：哪些是 DSH 专属，哪些不是

| 能力 | DSH | 非 DSH（multica / cron / CI） |
| --- | --- | --- |
| 调度配置 `records/distill/config.json` | `schedule` 服务对齐成 DSH 任务 | 平台自己的 cron；`memhub distill due` 判断该不该跑 |
| 模型 | `agent.model.select()` 在 `new_once` 首步前绑定 | **平台提供**；`config.model` 只写进 run 记录 |
| skill 注册 | `skills.register(memory-distill)` | 挂载 `SKILL.md`，或把 `memhub distill prompt` 输出当 instruction |
| 工具面 | DSH 工具 `memory_distill` / `memory_propose` | 同一套 MCP 工具（`memhub mcp`）或 CLI |
| 批次/审核/水位/curate | core（零宿主依赖） | **完全相同** |
| 审批面板 | DSH 内嵌或 `memhub serve` | `memhub serve`（127.0.0.1:7777） |
| 写入路径 | pending → 人批准 → knowledge/ | **完全相同**，没有第二套 |

一句话：**DSH 只是"闹钟 + 模型选择器 + skill 目录"；蒸馏逻辑不是 DSH 的。**

## 2. 两条接入路线

### 路线 A：MCP（推荐，能力最全）

平台支持 stdio MCP 时，注册一个 server 即可：

```json
{
  "mcpServers": {
    "memhub": {
      "command": "memhub",
      "args": ["mcp", "--root", "E:\\mem\\my-hub"]
    }
  }
}
```

- 工具：`memory_distill`（status/due/start/material/curate/finish/fail/queue/config）、
  `memory_propose`、`memory_search`、`memory_get`、`memory_cite`、`memory_close_task` 等。
- 平台 agent 用 `memory_distill` 跑完整环路，用 `memory_propose` 提交候选；
  `memory_commit` 在 MCP 上**恒定失败关闭**（审批只能走面板/CLI）。
- 不需要安装 DSH 插件；`memhub` 是独立 CLI/MCP 包。

### 路线 B：CLI + prompt（平台没有 MCP，或只有 shell）

平台只要能定时跑命令 + 把一段文本交给模型：

```powershell
# 1) 平台 cron 每次触发：先问该不该跑（退出码 0 才继续）
memhub distill due --root E:\mem\my-hub --json

# 2) 生成这一轮的任务 instruction（配置/阈值/范围已烘焙）
memhub distill prompt --root E:\mem\my-hub > task.md

# 3) 平台把 task.md 交给模型；模型按步骤执行：
memhub distill run start --root E:\mem\my-hub --run-id RUN-... --trigger schedule
memhub extract material --root E:\mem\my-hub > material.json
memhub curate --root E:\mem\my-hub
#    …模型读 material.json，写 proposals.json（带 origin/originId）…
memhub propose --root E:\mem\my-hub --input proposals.json
memhub distill run finish --root E:\mem\my-hub --run-id RUN-... --counts '{...}'
```

`memhub propose` 只写 `pending/`，**永远不会写 `knowledge/`**；人工在面板批准后才入库。
`origin` 决定进哪个队列（缺失/非 `"distill"` → 日常收件箱）；`originId` 决定批次分组
（缺失 → 核心直接拒绝，避免产生无法按批审核的孤儿候选）。

> **工作区身份**：`propose` 默认从**运行目录**解析 workspace（git remote > 目录名）。
> 平台调度器的 cwd 往往不是项目根，**显式传 `--workspace <id>` 最稳**：
> `memhub distill prompt --root <hub> --workspace <id>` 会把该参数写进所有命令；
> MCP 注册用 `memhub mcp --root <hub> --workspace <id>`。

## 3. 挂到 multica 的具体映射

multica（或任何 workflow/agent 平台）通常有三块配置；把下面三块对上即可
（字段名按平台实际 UI 映射，不要照抄 JSON 键名）：

| multica 概念 | 配什么 |
| --- | --- |
| **触发器 / 定时** | cron 或可视化调度；建议与 hub 配置一致（如每周一 09:00）。触发时先跑 `memhub distill due`，非 0 直接结束 |
| **Agent / 模型** | 用平台自己的模型（便宜模型做抽取、强模型做冲突裁决是业界默认）；hub 不注入 API key |
| **工具 / MCP** | 首选把 `memhub mcp --root <hub>` 注册为 stdio MCP；没有 MCP 则给 agent shell 权限跑 `memhub` 命令 |
| **Instruction / Skill** | 支持 skill 目录就挂 `skills/memory-distill/SKILL.md`；否则把 `memhub distill prompt` 的输出作为任务 instruction（已含核心规则） |

### 推荐的最小任务定义（伪代码，按平台语法改写）

```yaml
name: memory-distill
schedule: "0 9 * * 1"        # 每周一 09:00（与 config.schedule 对齐）
timezone: Asia/Shanghai
steps:
  - shell: memhub distill due --root E:\mem\my-hub
    when: exit_code == 0     # 不该跑就结束
  - agent:
      mcp: memhub             # 路线 A
      prompt: |
        加载 memory-distill skill（或直接使用 memhub distill prompt 的输出）。
        执行一轮蒸馏：due → start → material → curate → memory_propose（origin=distill, originId=RUN-xxxx）→ finish。
        绝不批准/commit；候选进面板「蒸馏审核」。
```

### 平台只能"跑一个 agent"、没有 MCP 也没有 shell？

那它只能做"读记忆 + 生成文本"，无法安全落 pending。两条选择：

1. 给 agent 一个 **HTTP 工具**指向 `memhub serve` 的本地 API（面板 API 不是为此设计的公开写接口，建议直接上 MCP）；
2. 让平台把结果输出到文件，由宿主机上的 cron 调 `memhub propose`（路线 B 的变体）。

## 4. 与 DSH 共存：避免双触发

同一台机器同时装 DSH 宿主和 multica 时，只保留一个触发器：

- 用 multica：在 DSH 宿主插件配置里设 `distillSchedule: false`（或干脆不装 host 插件，只跑 `memhub serve`）。
- 用 DSH：multica 侧不要建定时任务。
- 两个都开会让两套会话同时 `start`；`concurrency: forbid` 只能挡住一个，另一套仍会产出重复候选。

## 5. 迁移/试点检查单

1. `memhub mcp --root <hub>` 能被平台连上，`tools/list` 含 `memory_distill`。
2. `memhub distill due --root <hub>` 退出码符合预期（0=该跑，1=不跑）。
3. `memhub distill prompt --root <hub>` 输出里能看到当前 config 的 model/scope/thresholds。
4. 用临时 hub 跑一次：`start → material → propose --input → finish`，检查：
   - `pending/PRO-*.md` 的 `origin: distill` + `origin_id` 正确；
   - `records/extract-state.json` 水位推进；
   - 面板「蒸馏审核」出现该批次，日常收件箱**不**出现。
5. 失败路径：`distill run fail` 不推进水位，下次可重跑。
6. 真实 hub 上先 `enabled:false` 手动触发一次，确认候选质量后再开定时。

## 6. 边界与注意

- **hub 不持有模型/API key**：`config.model` 在非 DSH 平台只是记录；别把 key 写进 hub。
- **没有 MCP 时审批仍走面板/CLI**：`memhub inbox approve` 是人工通道；平台 agent 不应有该权限。
- **`new_once` 是 DSH 专属的会话复用**：其他平台每次自己决定新会话还是复用；hub 不关心。
- **零网络**：MCP/CLI 全本地；面板只绑 127.0.0.1。
- **skill 是说明书不是执行器**：它需要 MCP/CLI 才能落 pending；平台若不能给工具，只能做"只读建议"。
