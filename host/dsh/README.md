# dsh-agent-memory-hub — DSH 插件

[agent-memory-hub](https://github.com/zhiwuli0228/agent-memory-hub) 的 DeepSeek Harness（DSH）宿主适配层：一个薄的 cordis 插件壳，把记忆中枢的 9 个 `memory_*` 工具挂进 DSH。全部记忆逻辑在 [`agent-memory-hub`](https://www.npmjs.com/package/agent-memory-hub) core（已随本包 esbuild 打包，约 42KB，零运行时依赖）。

## 安装

DSH 内（插件管理 / `plugin_manager`）：

```
install_bundle dsh-agent-memory-hub
```

或任何 npm 客户端：`npm i dsh-agent-memory-hub`，重启 DSH。**不需要先手动初始化 hub**：
插件首次激活时会自己建一个（默认 `~/mem-hub`），并把侧栏「记忆中枢」面板的数据源
（`127.0.0.1:7777`）一起启动。

改名（scoped）发行版——如内网 `@digitalview/dsh-agent-memory-hub`——同样安装：client 半在**发行名集合**下注册（上游名 + 内网名都注册，`__ModuleLoader__.load` 的重复注册会被吞掉；boot 图按行包名命中其一即可，多余 id 无行引用、永不物化），`plugins.row.config` 键按候选包名各注册一份；发包脚本同步改写补丁行 `name`（见 `scripts/publish-digitalview.mjs`）。改名 fork 需把新包名加进 `client.js` 的 `MODULE_IDS` 列表。

## 兼容性

- DSH `>=0.2.0-rc.1 <0.4.0`，**含 `0.2.3-alpha` 与 `0.3.0-rc.1`**：alpha 把工具执行器改成 tool registry 后，
  `ctx.tools.get()` 在 root 选择前会抛 `TOOL_REGISTRY_UNAVAILABLE`；0.1.93 起把这次查询失败
  当作"冲突状态未知"处理，照常注册 9 个工具，不再让整个插件行加载失败。
- 同一份构建同时兼容 `0.2.2-rc.5`、`0.2.3-alpha.3` 与 `0.3.0-rc.1`（React 19 客户端运行时），
  行为不变；不需要为各版本单独装包。客户端半边只用稳定的 React API
  （`createElement` + hooks，运行时从模块表 `require('react')`），不打包 React 副本，
  因此同时兼容 React 18（0.2.2-）与 React 19（0.2.3-alpha.2+）宿主。

## 配置（明确设置记忆根目录）

DSH **Settings → Plugins → Agent Memory Hub**（bundle 页）→ 该 bundle 下的 **记忆中枢** 插件行 → 行上的 **「配置」/齿轮** 就是入口：

| 字段 | 说明 |
|---|---|
| `root` | **记忆根目录（绝对路径）**。留空走下面的零配置解析；新机器建议填固定路径，如 `D:\mem\my-hub` |
| `panelPort` | 审核面板端口，默认 7777；`0` = OS 分配；同一台机器多个 profile 要错开 |
| `toolConflict` | 与旧 `dsh-memory-hub` 等重名时：`skip` 保留现有工具，`suffix` 注册为 `memory_*__amh` |
| `autoInit` | root 不存在时自动建 hub（默认 true）；`false` 保持只读，未初始化则禁用并打印自救命令 |
| `distillSchedule` | 是否把定时蒸馏配置同步为 DSH schedule 任务 |

> 这个配置页由本插件的 client half 注册 `plugins.row.config` 渲染；只导出 Host `Config` 不会自动出现行内「配置」按钮。升级后刷新 DSH 页面即可看到。

root 解析顺序（ADR-0032）：

1. 本行 `config.root`
2. `$MEMHUB_ROOT`
3. 从宿主进程 cwd 向上最近的已初始化 hub（只发现，不创建）
4. `~/mem-hub`（与 `memhub install` 同一默认落点）

解析结果尚未初始化时，插件会调用 `initHub()` 补齐目录骨架（幂等，只建目录 / `hub.yaml` / 账本文件，不写任何知识条目）。`autoInit: false` 时保持只读并打印 `memhub init --root <root>`。

**DSH-only 不需要 `memhub` CLI**；只有独立 CLI/MCP 宿主才需要 `npm i -g agent-memory-hub`（或 `npx agent-memory-hub`）。不要设机器级 `MEMHUB_ROOT`，其他工具优先 `--root`。

多 profile（desktop + web 同机）不要共用端口：给其中一个 `panelPort`（或环境变量 `DSH_AMH_PANEL_PORT`）设不同值。控制台地址由宿主注入页面（`globalThis.__MEMHUB_PANEL_BASE__`），客户端不需要猜端口；`0` 表示交给 OS 分配。

### 一键迁移

- 面板顶部 **「设置」页 → 记忆根目录（全局）** → 填新绝对路径 → **迁移并切换**：复制并校验整个 hub、更新 DSH 插件 `root`、插件重启；旧目录保留为备份。目标目录**不必事先创建**；已经建好的空目录也可以直接用（复制进该目录，不会删除重建——所以即使资源管理器正开着它也不会 EPERM）。
- CLI（仅非 DSH 宿主需要）：`memhub migrate --from <旧目录> --to <新目录>`（默认复制+校验；`--move` 在校验通过后删除旧目录）。
- 其他工具：迁移后用 `memhub mcp --root <新目录>` 或 `memhub install <host> --root <新目录>`，优先 `--root`。

## 诊断

侧栏面板打不开时，看宿主日志里的 `agent-memory-hub-dsh:` 行：

- `using hub: <path>` / `... is now initialized` — 正常；
- `autoInit is off` — 保持只读，按提示跑 `memhub init --root <root>`；
- `panel console serving at http://127.0.0.1:<port>/` — 控制台已绑定；
- `panel port <p> already serving — reusing it` — 同机已有实例，面板会连那个。

## 工具面（9 个）

| 工具 | 作用 |
| --- | --- |
| `memory_search` / `memory_get` | 本地检索（CJK 分词 + 倒排 + BM25-lite）/ 读单条 |
| `memory_status` | 自检 + **数据新鲜度**（lastPullAt/lastPublishedAt/lastExtractAt）|
| `memory_propose` | 创建候选提案（**永不直接写 knowledge/**，人工批准闸门） |
| `memory_preflight` | 上下文注入（L0 静态包） |
| `memory_cite` / `memory_close_task` | 引用记账 / 任务收尾 |
| `memory_dejavu` | 会话去重索引（token + preview，不存正文）|
| `memory_distill` | 定时蒸馏编排（ADR-0031）：status/due/start/material/curate/finish/fail/queue/config；hub 不调模型，产物进「蒸馏审核」|

## 定时蒸馏（ADR-0031）

hub 的 `records/distill/config.json` 由面板「蒸馏」页写入；本插件把它对齐成一条 DSH
`schedule` 任务（daily/weekly/interval，标题按 hub root 隔离）。保存配置即对齐，
无需重启；`distillSchedule: false` 可关掉宿主侧、交给外部 cron/CI。

- **模型**：配置了 `model` 时任务用 `new_once`，插件在 `agent/created` 首步前调用
  `agent.model.select()`；未配置则跟随宿主默认。
- **执行**：到点新建/复用会话，提示词要求调用 `memory_distill` 工具 + `memory-distill`
  skill；所有候选仍需人在面板批准。
- **无 DSH 时**：`memhub distill due`（退出码 0/1）+ `memhub distill run ...` 由任意调度器驱动。

## 运行时零网络

检索、提案、批准、引用全部走本地文件（`knowledge/` + 倒排索引）。远端记忆库服务只是**发布/同步通道**：`memhub publish`（可定义出口，ADR-0015）失败自动降级报错、水位线不动、重试安全——远端挂了不影响任何宿主的运行时效果，agent 可通过 `memory_status` 的 freshness 字段感知知识边界。

## 跨宿主

同一核心也以独立 MCP server / CLI 分发（`npm i agent-memory-hub`）：

```sh
memhub mcp --root <hub>     # Claude Code / OpenCode 等 MCP 宿主挂载
memhub extract material     # 任何 workflow 平台的定时萃取原料
memhub publish              # 按你定义的出口发布到团队记忆库
```

规范与对接文档：[docs/02-spec](https://github.com/zhiwuli0228/agent-memory-hub/tree/main/docs/02-spec) · [docs/03-usage](https://github.com/zhiwuli0228/agent-memory-hub/tree/main/docs/03-usage)
