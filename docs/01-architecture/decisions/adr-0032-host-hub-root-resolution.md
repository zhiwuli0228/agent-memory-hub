# ADR-0032: DSH 宿主零配置 root 解析与自初始化

## 状态
已采纳（2026-11-29；随 v0.1.57 落地）

## 背景

用户报告：在 DSH 里安装 `dsh-agent-memory-hub` 后，侧栏「记忆中枢」面板打不开，
永远停在「本地控制台尚未就绪」。诊断结论（2026-11-29）：

- 面板只是一个指向 `127.0.0.1:7777` 的 iframe 壳 + 5 秒探活（`host/dsh/client.js`）；
  该端口无监听 → 面板只能渲染回退页。
- 宿主端在 `hub.isHubInitialized(root)` 为 false 时**直接 `return`**，
  连内嵌控制台也一起跳过（`host/dsh/src/index.ts`），只在宿主日志留一条 warn。
- root 解析当时只有 `config.root → $MEMHUB_ROOT → process.cwd()`。
  而 README 与 `cordis.patch.yml` 注释承诺的是
  「`$MEMHUB_ROOT` → 会话工作目录里含 `hub.yaml` 的目录 → 合成目录」——
  **承诺的两个分支从未实现**，且 DSH 是单宿主进程服务多会话，
  `process.cwd()` 取不到会话工作目录。结果是：装完、重启、什么都不配，
  必然进入自禁用，7777 永远空，面板永远离线。
- 回退页给出的自救命令 `memhub serve --root <hub>` 在未安装 core CLI 的机器上
  不存在（`where memhub` 为空），且当时机器上没有任何已初始化的 hub。

结论：这是代码 bug（解析未按契约实现 + 失败时静默连控制台一起关掉），
环境（没有 hub）只是触发条件。

## 决策

1. **root 四级解析**（`host/dsh/src/host-types.ts`）：
   `config.root` → `$MEMHUB_ROOT` → 自 `process.cwd()` 向上最近的已初始化 hub
   → `~/mem-hub`。第三级只**发现**已存在的 hub，绝不在项目目录里凭空创建；
   第四级与 `memhub install` 的默认落点一致。空字符串视为未配置。
2. **自初始化**（`autoInit`，默认 `true`）：解析结果未初始化时调用 core 的
   `initHub()`（幂等），而不是自禁用。`initHub` 只补齐目录骨架、
   `records/ledger.jsonl`、`hub.yaml`、`MEMORY-HUB.md` 与 `.gitignore`，
   不写任何 knowledge/ 条目，人批准闸门不受影响。
3. **`autoInit: false` 保留原语义**：不写盘、不起工具、控制台也不起，
   但警告文案必须给出可执行的 `memhub init --root <root>` 与解析到的路径。
4. **控制台随插件生命周期常开**：解析到可用 root 就绑定端口；
   `panelPort: 0` 允许 OS 分配端口（测试与多 profile 场景）。
5. **端口不再由客户端猜**：宿主通过 `webserver/index-inject` 注入
   `{kind:'global', name:'__MEMHUB_PANEL_BASE__', value:'http://127.0.0.1:<port>'}`，
   客户端优先读它、缺失才回退 `127.0.0.1:7777`。原实现把 7777 写死，
   而 `panelPort`/`DSH_AMH_PANEL_PORT` 是可配置的——一旦改端口，面板永久离线。

## 为什么不是别的

| 候选 | 放弃原因 |
| --- | --- |
| 保持 fail-closed（未初始化就消失） | 这正是 bug 本体：唯一的数据源与控制台一起消失，GUI 无法自诊断、无法自救 |
| 用 `process.cwd()` 当默认 hub 并在其中 init | 宿主 cwd 是应用安装目录；把 hub 建到安装目录或任意 cwd 违背「绝不落 temp/cwd」的既有决策 |
| 按会话工作目录解析 root | 一个宿主进程服务多会话、多 cwd，apply 时无会话上下文；工具与控制台必须共享同一个 root，不能按会话漂移 |
| 让客户端自己探多个端口 | 端口可任意配置，枚举不可靠；注入一个权威 URL 更简单 |
| 回退页只改文案 | 文案不能替代数据源；`memhub` 不一定在 PATH |

## 后果

- 首次安装即工作：`~/mem-hub` 被创建，8 个 `memory_*` 工具注册，控制台自动绑定，
  侧栏面板直接显示控制台。用户不再需要先手动 init。
- 显式配置（`config.root` / `MEMHUB_ROOT`）指向不存在的目录时也会被初始化——
  这是「我把 hub 放这里」的显式意图；不想要写盘就设 `autoInit: false`。
- hub 数据结构、知识格式、审批闸门、零网络运行时语义**均未改变**；
  只是解析与启动路径变得可解释、可恢复。
- 回归测试锁定：root 优先级、`autoInit` 开关、端口发布与卸载关停
  （`host/dsh/tests/host/adapter.test.ts`、`tests/client-surface.test.ts`）。
