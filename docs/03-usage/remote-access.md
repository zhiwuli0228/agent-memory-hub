# 远程接入流程（中心仓 / 个人仓 / 腾讯 Memory Hub）

> 用途：把一台新机器接入现有记忆体系；把远程仓库、账号、Key 集中到面板。
> 当前环境：腾讯云 `43.138.213.197`，账号 `lizhiwu`。

## 1. 三层数据关系

```text
本地 hub
  .git            → central.git      共享 L1/L2/L3（腾讯云，团队级权威）
  .git-personal   → personal/<user>.git  个人私有 L2/L3
  backup          → GitHub memory-hub-data  团队/部门级共享备份
                      （admin 统一推送，成员选择性接入）

腾讯 Memory Hub 8125（TencentDB）
  → 运行时私仓（个人）+ 公共仓（团队），L0/L1/L2、Agent、Skill、账号
  → 与 Git 中心仓不是同一份数据

GitHub memory-hub-data
  → role=backup：自动同步（autoSync.pushBackup）与每次审核入库/更新后自动推送；
  → 由管理员统一推送，团队成员用 `sync init --remote git@github.com:zhiwuli0228/memory-hub-data.git` 选择性接入；
  → 不是中心仓，中心权威仍是腾讯云 central.git。
```

**ADR-0035 腾讯数据面**（`memhub tencent status|push|pull|config` / 面板 设置 → 腾讯 TencentDB 数据面）：

官方产品：**云数据库 Agent Memory（TencentDB Agent Memory）V3 API**（[API 简介](https://cloud.tencent.com/document/product/1813/132001) / [调用方式](https://cloud.tencent.com/document/product/1813/135146) / [自研 Agent 接入指引](https://cloud.tencent.com/document/product/1813/132103) / [SDK 简介](https://cloud.tencent.com/document/product/1813/135117)）。本实现的协议即官方 V3：全 POST + JSON，`Authorization: Bearer <API Key>` + `x-tdai-service-id`，信封 `{code,message,request_id,data}`，隔离维度 `team_id > user_id > agent_id > session_id`。**本地为准**：腾讯侧只做 L3 核心镜像（中转存储），L1/L2 不进腾讯、不依赖腾讯侧 LLM 抽取。

| 数据 | 去向 | 谁推 | 隔离 |
| --- | --- | --- | --- |
| 个人已审核 **L3 核心**（knowledge-private/） | TencentDB **私仓核心文件** | 任何用户（本人） | `user_id=<本人>`，team_id 空 |
| 团队/部门已审核 **L3 核心**（共享层） | TencentDB **公共仓核心文件** | **仅管理员 hub** | `team_id=<团队>` |
| L1 原子 / L2 场景 | **不进腾讯**（本地为准） | — | — |

- 写通道 = 官方 `/v3/core/write`（**L3 核心镜像**：每作用域一份文件、整份覆盖、版本递增；**零抽取**——腾讯侧不做 LLM 抽取，本地是唯一事实源）；失败进 `records/tencent-outbox.jsonl` 幂等重放；内容哈希不变即跳过（幂等）；
- `pull` 读回本人私仓核心文件，本地没有且未处理过的条目 → 生成 pending 候选（人工批准才入库），支撑**多机同步**（A 机推、B 机拉）；
- 请求带官方身份头 `x-tdai-user-id / x-tdai-team-id / x-tdai-agent-id`（审计/资产注册）；`agent_id` 留空=default agent（自托管实例最稳），官方云实例多 Agent 场景再显式填控制台注册的 agent_id；
- user_key 加密存 `records/tencent-secrets.json`，不落明文；默认零网络（未启用不发请求）。

### 推送模式（默认手动，类 git 提交）

- **默认手动**：审核通过后**不自动推送**。在面板「一键推送（L3 核心镜像）」勾选私仓/公共仓后手动推送，或 CLI：
  ```powershell
  memhub tencent push --root <hub> --target all                 # 镜像私仓 + 公共仓的 L3 核心
  memhub tencent push --root <hub> --target private             # 只镜像私仓
  memhub tencent push --root <hub> --target team                # 只镜像公共仓（管理员）
  ```
- **实时推送**（可选）：面板点「开启实时推送」或 `memhub tencent config --auto-push`，审核入库/更新/废弃后自动触发 + 300s 定时兜底。
- **审计记录**：每次 push/pull 追加 `records/tencent-push-log.jsonl`（时间/模式/通道/镜像数/条目数/成败）；面板「推送/同步记录」或 `memhub tencent log --root <hub>` 查看。

### 数据面访问：官方云实例（推荐，HTTPS 公网免隧道）

按官方用法：在 [Memory 控制台](https://console.cloud.tencent.com/tdai/memory) 开通并创建 Memory 实例，把「API 接入信息」的三要素填进 hub（面板 设置 → 腾讯 TencentDB 数据面，或 CLI）：

| 配置项 | 取值 | 说明 |
| --- | --- | --- |
| `url` | `https://memory.tdai.tencentyun.com`（或实例专属 endpoint） | 官方 V3 服务地址，仅 HTTPS |
| `user_key` | `sk-...`（API Key） | 对应 `Authorization: Bearer <API Key>` |
| `service_id` | `tdai-mem-xxxxxxxx` | 实例 ID，对应 `x-tdai-service-id` |

成员 hub 再填 `user_id=<本人>` 勾选「推私仓」；管理员 hub 额外填 `team_id` 勾选「管理员 + 推公共仓」。

```powershell
memhub tencent config --root <hub> --url https://memory.tdai.tencentyun.com --service tdai-mem-xxxx --user lizhiwu --team team-ops --admin --push-personal --push-team --key sk-...
memhub tencent status --root <hub>     # ping ok = 数据面连通
memhub tencent push --root <hub> --target all   # 一键推送
```

### 数据面访问：自托管数据面（当前 43.138.213.197:8420，回退形态）

自部署的 MemoryCore（8420，即 `/v3/*` 数据面）监听 `0.0.0.0`、本机防火墙全开；云安全组放行 TCP 8420 后可直接公网直连 `url=http://43.138.213.197:8420`（默认值）。未放行时用 SSH 隧道回退：

```powershell
# 后台常驻（脚本见 scripts/cloud-e2e/start-memhub-tunnel.ps1，自带掉线自愈 + 登录自启）
powershell -WindowStyle Hidden -File scripts\cloud-e2e\start-memhub-tunnel.ps1
# 等价命令：ssh -o BatchMode=yes -N -L 8420:127.0.0.1:8420 memhub-lizhiwu
```

- 隧道是本机到 `43.138.213.197` 的加密通道，memory 数据不经过公网明文；
- 隧道断了 push 会进 outbox，隧道恢复后自动重放。
- 自托管形态下 `url=http://127.0.0.1:8420`、`service_id=default`。

不要把 8125 里的运行时记忆和 Git 的 100 条 Markdown 当成同一份。

## 2. 新机器接入（同一用户 lizhiwu）

### 2.1 生成密钥

在新机器：

```powershell
ssh-keygen -t ed25519 -N "" -C "lizhiwu@new-machine" -f "$env:USERPROFILE\.ssh\amh_lizhiwu_ed25519"
Get-Content "$env:USERPROFILE\.ssh\amh_lizhiwu_ed25519.pub"
```

把公钥交给管理员，加入云端 `/home/lizhiwu/.ssh/authorized_keys`。
不要复制其他机器的私钥。

### 2.2 SSH 配置

```text
Host memhub-lizhiwu
  HostName 43.138.213.197
  HostKeyAlias 43.138.213.197
  User lizhiwu
  IdentityFile C:/Users/<你>/.ssh/amh_lizhiwu_ed25519
  IdentitiesOnly yes
```

验证：

```powershell
ssh memhub-lizhiwu whoami
```

### 2.3 安装/初始化

DSH 用户可直接装插件；独立 CLI：

```powershell
npm i -g agent-memory-hub
memhub init --root C:\memhub\lizhiwu
```

已有 hub 则跳过 `init`。

### 2.4 配置两个 Git 远程

```powershell
memhub sync init --root C:\memhub\lizhiwu --remote memhub-lizhiwu:/srv/memhub/central.git
memhub sync pull --root C:\memhub\lizhiwu

memhub personal init --root C:\memhub\lizhiwu --remote memhub-lizhiwu:/srv/memhub/personal/lizhiwu.git
memhub personal sync --root C:\memhub\lizhiwu
```

或在面板：

```text
设置 → 手动配置远程仓库
中心仓：memhub-lizhiwu:/srv/memhub/central.git
个人仓：memhub-lizhiwu:/srv/memhub/personal/lizhiwu.git
```

## 3. 面板集中管理

「设置 → 远程仓库与凭据」支持：

- 名称、URL、角色（central/personal/backup）、组；
- 账号、Key / token、SSH 私钥路径；
- 设为当前中心/个人仓；
- 复制账号/Key 明文；
- 删除/编辑；
- 自动同步开关、立即同步。

默认组：

```text
personal / team / department / backup
```

可新增自定义组。

### 凭据安全

```text
records/federation.json          配置（gitignored）
records/federation-secrets.json  账号/Key AES-256-GCM 密文
records/.federation.key          本机随机密钥
```

- 列表只显示掩码；
- 复制按钮通过本机 loopback `reveal` API 临时解密；
- 明文不写入 Git、日志或远程；
- 换机器需要重新配置/拷贝凭据。

## 4. 自动同步

- 面板开启后默认 300 秒；
- 只 **pull**，不自动 push；
- 失败不覆盖本地；
- 使用当前 active 的 central/personal 远程；
- 支持 `sshKeyPath` 作为 `GIT_SSH_COMMAND`；
- API：`POST /api/federation/sync`。

手动：

```powershell
memhub sync pull --root C:\memhub\lizhiwu
memhub personal sync --root C:\memhub\lizhiwu
```

## 5. Git 写入规则

- 成员推分支：

```powershell
memhub sync push --root <hub> --branch lizhiwu/<topic>
```

- 中心仓 `pre-receive`：
  - 成员直推 master → 拒绝；
  - 成员改 `knowledge/department/` → 拒绝；
  - `knowledge-private/`、`.git-personal/` → 拒绝；
- 管理员审查后合并 master；
- 个人仓只属于本人，不同用户不能共用一个 personal 仓。

## 6. 腾讯 Memory Hub（8125）

入口：

```text
http://43.138.213.197:8125/
```

用途：

- 用户/团队/角色；
- user_key / API Key；
- 运行时 L0/L1/L2；
- Agent / Skill。

它**不是** Git 中心仓的 Web 文件浏览器；Git 中心仓仍是：

```text
memhub-lizhiwu:/srv/memhub/central.git
```

## 7. 验证清单

```text
[ ] ssh memhub-lizhiwu whoami → lizhiwu
[ ] 中心仓 pull 成功
[ ] 个人仓 personal sync 成功
[ ] 面板远程列表显示掩码
[ ] 复制账号/Key 明文成功
[ ] 自动同步开关可见
[ ] 本地检索可用（离线）
[ ] 成员分支 push 后由管理员合并
```

相关文档：

- [memory-construction.md](memory-construction.md) — L1/L2/L3 构建；
- [memory-layers.md](memory-layers.md) — 本地分层与本地优先；
- [remote-registry.md](remote-registry.md) — 远程仓库/凭据 API。
