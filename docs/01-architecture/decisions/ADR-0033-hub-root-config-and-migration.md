# ADR-0033：记忆根目录的显式配置与一键迁移

- 状态：已接受
- 日期：2026-11-29
- 相关：ADR-0012（面板）、ADR-0031（定时蒸馏）

## 背景

插件原先只按 `$MEMHUB_ROOT` 或进程 cwd 解析 hub root，profile patch 里的
`config.root` 没有 schema，DSH 插件设置页看不到字段。换机器安装后，用户只能猜
目录，或者手改 profile patch；迁移已有 hub 也没有受支持的入口。

## 决策

1. **配置面**：Host 插件导出 `Config`（schemastery），字段 `root` / `panelPort` /
   `toolConflict` / `distillSchedule`。DSH Settings → Plugins 直接渲染，`root` 是
   唯一显式的记忆根目录入口。
2. **解析顺序**：`config.root`（非空）→ `$MEMHUB_ROOT` → 当前工作目录（含 `hub.yaml`）。
   `root` 留空保留旧装法；未初始化时明确日志并禁用工具，不静默改目录。
3. **迁移**：`migrateHub(from,to)` 先复制到临时目录，校验 `hub.yaml`/ledger/条目数，
   再原子改名；默认保留旧目录（备份），`--move` 才删除。迁移前检查 writer lease，
   复制后清除新 hub 的 stale lock，并在新 ledger 写 `hub.migrated`。
4. **一键**：面板顶部「设置」页 → 记忆根目录（全局）调用 host bridge：复制/校验 → `configEditor.edit`
   更新插件 `root` → 插件重载。没有 DSH 时用 `memhub migrate`，其他工具改
   `--root` / `MEMHUB_ROOT` / `memhub install <host> --root`。

## 后果

- 新机器上的配置路径可发现、可验证；不再依赖 cwd 猜目录。
- 迁移可回滚（旧目录保留），复制失败不会留下半成品目标。
- 迁移不改变条目 ID/账本/引用；外部宿主需要各自更新 root（命令已提供）。

