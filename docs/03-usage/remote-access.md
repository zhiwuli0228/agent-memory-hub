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

| 数据 | 去向 | 谁推 | 隔离 |
| --- | --- | --- | --- |
| 个人（knowledge-private/） | TencentDB **私仓** | 任何用户（本人） | `user_id=<本人>`，team_id 空 |
| 团队/部门共享层 | TencentDB **公共仓** | **仅管理员 hub** | `team_id=<团队>` |

- 新知识写通道 = `/v3/conversation/add`（腾讯侧异步抽取为 L1/L2）；失败进 `records/tencent-outbox.jsonl` 幂等重放；
- `pull` 把本人私仓 L1/L2 增量转为本地 pending 候选（人工批准才入库）；
- user_key 加密存 `records/tencent-secrets.json`，不落明文；默认零网络（未启用不发请求）。

### 推送模式（默认手动，类 git 提交）

- **默认手动**：审核通过后**不自动推送**。在面板「一键推送」勾选私仓/公共仓（可只填指定条目 id）后手动推送，或 CLI：
  ```powershell
  memhub tencent push --root <hub> --target all                 # 推全部未推条目
  memhub tencent push --root <hub> --target private             # 只推私仓
  memhub tencent push --root <hub> --target team --ids KNO-1,KNO-2   # 只推指定条目到公共仓
  ```
- **实时推送**（可选）：面板点「开启实时推送」或 `memhub tencent config --auto-push`，审核入库/更新/废弃后自动触发 + 300s 定时兜底。
- **审计记录**：每次 push/pull 追加 `records/tencent-push-log.jsonl`（时间/模式/通道/条目/条数/成败）；面板「推送/同步记录」或 `memhub tencent log --root <hub>` 查看。

### 数据面访问（必须的 SSH 隧道）

腾讯 MemoryCore（8420，即 `/v3/*` 数据面）只监听云主机回环，公网安全组未放行 —— 任何机器的 hub 要 push/pull TencentDB，必须先建 SSH 本地转发，并把 `tencent.url` 配成 `http://127.0.0.1:8420`：

```powershell
# 后台常驻（脚本见 scripts/cloud-e2e/start-memhub-tunnel.ps1）
powershell -WindowStyle Hidden -File scripts\cloud-e2e\start-memhub-tunnel.ps1
# 等价命令：ssh -o BatchMode=yes -N -L 8420:127.0.0.1:8420 memhub-lizhiwu
```

- 隧道是本机到 `43.138.213.197` 的加密通道，memory 数据不经过公网明文；
- 建议开机自启（任务计划程序）或与 DSH 一起常驻；隧道断了 push 会进 outbox，隧道恢复后自动重放；
- 面板「设置 → 腾讯 TencentDB 数据面」填 `url=http://127.0.0.1:8420`、`user_id=<本人>`、user_key，勾选「推私仓」保存启用；
- 管理员 hub 额外填 `team_id` 并勾选「管理员 + 推公共仓」。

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
