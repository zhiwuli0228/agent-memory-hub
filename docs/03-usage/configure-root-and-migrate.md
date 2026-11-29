# 配置记忆根目录与迁移

## 1. DSH：插件设置里明确指定

1. 先创建/准备 hub：

   ```sh
   memhub init --root D:\mem\my-hub
   ```

2. 打开 DSH **Settings → Plugins**，进入已安装的 **Agent Memory Hub** bundle 页；
3. 在该 bundle 下的 **记忆中枢** 插件行点 **「配置」/齿轮**（不是 bundle 本身的开关）；
4. 把 `root` 填成**绝对路径** `D:\mem\my-hub`。
5. 保存后插件重载；工具注册日志会打印 `hub: D:\mem\my-hub`。

字段说明：

| 字段 | 默认 | 说明 |
|---|---|---|
| `root` | 空 | 记忆根目录。空 = `$MEMHUB_ROOT` 或会话工作目录（兼容旧装法）；跨机器/迁移后必须填固定绝对路径 |
| `panelPort` | 7777 | 审核面板端口；同机多 profile 错开 |
| `toolConflict` | `skip` | 与旧插件工具重名时保留现有（skip）或改名为 `memory_*__amh`（suffix） |
| `distillSchedule` | `true` | 是否把定时蒸馏配置同步成 DSH schedule 任务 |

> `root` 未初始化时插件不会静默换目录：日志明确提示，记忆工具不注册；在设置里改对路径即可。
> 同一台机器只有一个 profile 时不需要设置 `MEMHUB_ROOT`；设置项优先于环境变量。

## 2. 一键迁移（DSH 面板）

面板顶部 **「设置」页 → 记忆根目录（全局）** → 输入新绝对路径 → **迁移并切换**。

流程：

1. 复制整个 hub 到新目录（临时目录 + 校验 `hub.yaml`/ledger/条目数）；
2. 通过 DSH `configEditor` 把插件 `root` 写成新路径；
3. 插件重载，面板在新根目录启动；
4. 旧目录保留为备份（默认不删除）。

失败时不会覆盖已有目标；复制校验失败会清理临时目录。

## 3. 命令行（DSH/其他工具/服务器）

```sh
# 复制 + 校验，旧目录保留
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub

# 校验通过后删除旧目录（不可逆）
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub --move
```

其他工具迁移后要指向新目录：

```sh
memhub mcp --root D:\mem\new-hub              # MCP 宿主（Claude Code / OpenCode…）
memhub install claude-code --root D:\mem\new-hub   # 重写宿主配置 + 环境变量
export MEMHUB_ROOT=D:\mem\new-hub            # 或 PowerShell: setx MEMHUB_ROOT ...
```

`--root` 优先于 `MEMHUB_ROOT`；`MEMHUB_ROOT` 优先于当前工作目录。

## 4. 回滚

- 面板/CLI 复制迁移：旧目录还在，把 DSH 设置里的 `root` 改回旧路径即可。
- 用了 `--move`：旧目录已删除，只能从备份/版本库恢复。
- 迁移不会改变条目 ID、账本或引用；新 hub 的 `records/ledger.jsonl` 末尾会写一条 `hub.migrated`。

## 5. 注意

- 目标目录必须为空或不存在；不要在源目录内部。
- 迁移前停止其他写入者（面板会检查 writer lease）。
- 迁移会复制 `.git`（如果 hub 是 git 仓库）；提交历史一并保留。
- 同一 hub 不要同时被 DSH 和外部 MCP/CLI 写入；用 writer lock 串行。
