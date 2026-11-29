# 配置记忆根目录与迁移

## 1. DSH：插件设置里明确指定

**DSH 里不需要 `memhub` 命令在 PATH 上**：插件内置 core，root 指向不存在或空目录时会自动初始化。

1. 打开 DSH **Settings → Plugins**，进入已安装的 **Agent Memory Hub** bundle 页；
2. 在该 bundle 下的 **记忆中枢** 插件行点 **「配置」/齿轮**（不是 bundle 本身的开关）；
3. 把 `root` 填成**绝对路径** `D:\mem\my-hub`；目录不存在/为空会自动创建 hub 模板。
4. 保存后插件重载；工具注册日志会打印 `hub: D:\mem\my-hub`。

> 如果目录里已有其它文件但没有 `hub.yaml`，插件会拒绝初始化并告警，不会覆盖。
> 只有你想用 CLI 时才需要 `npm i -g agent-memory-hub`；DSH-only 安装不需要。

可选（已安装 CLI 时）：

```sh
memhub init --root D:\mem\my-hub
```

字段说明：

| 字段 | 默认 | 说明 |
|---|---|---|
| `root` | 空 | 记忆根目录。空 = `$MEMHUB_ROOT` 或会话工作目录（兼容旧装法）；跨机器/迁移后必须填固定绝对路径 |
| `panelPort` | 7777 | 审核面板端口；同机多 profile 错开 |
| `toolConflict` | `skip` | 与旧插件工具重名时保留现有（skip）或改名为 `memory_*__amh`（suffix） |
| `distillSchedule` | `true` | 是否把定时蒸馏配置同步成 DSH schedule 任务 |

> `root` 未初始化且不符合自动初始化条件时，插件不会静默换目录：日志明确提示，记忆工具不注册。
> **不要设机器级 `MEMHUB_ROOT`**；DSH 有 `root` 时它被忽略，其他工具优先每次带 `--root`。

## 2. 一键迁移（DSH 面板）

面板顶部 **「设置」页 → 记忆根目录（全局）** → 输入新绝对路径 → **迁移并切换**。

流程：

1. 复制整个 hub 到新目录（临时目录 + 校验 `hub.yaml`/ledger/条目数）；
2. 通过 DSH `configEditor` 把插件 `root` 写成新路径；
3. 插件重载，面板在新根目录启动；
4. 旧目录保留为备份（默认不删除）。

失败时不会覆盖已有目标；复制校验失败会清理临时目录。

## 3. 命令行（只有非 DSH 宿主才需要）

```sh
npm i -g agent-memory-hub      # 提供 memhub；不想全局安装可用 npx agent-memory-hub
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub --move
```

其他工具迁移后要指向新目录：

```sh
memhub mcp --root D:\mem\new-hub              # MCP 宿主（Claude Code / OpenCode…）
memhub install claude-code --root D:\mem\new-hub   # 重写宿主配置
```

**不要** `setx MEMHUB_ROOT` 设机器级环境变量。`--root` 足够，且优先于环境变量；
`MEMHUB_ROOT` 只是 DSH root 为空时的旧兼容 fallback，DSH 有 root 时完全忽略它。

## 4. 回滚

- 面板/CLI 复制迁移：旧目录还在，把 DSH 设置里的 `root` 改回旧路径即可。
- 用了 `--move`：旧目录已删除，只能从备份/版本库恢复。
- 迁移不会改变条目 ID、账本或引用；新 hub 的 `records/ledger.jsonl` 末尾会写一条 `hub.migrated`。

## 5. 注意

- 目标目录必须为空或不存在；不要在源目录内部。
- 迁移前停止其他写入者（面板会检查 writer lease）。
- 迁移会复制 `.git`（如果 hub 是 git 仓库）；提交历史一并保留。
- 同一 hub 不要同时被 DSH 和外部 MCP/CLI 写入；用 writer lock 串行。
