# 云地协同 · 三级管理实机测试报告（2026-11-29）

> 目标：真实云服务器 + 本机 + 独立电脑，验证个人/团队/部门三级、同步、隔离、
> 冲突与降级。本文记录截至本轮的**真实执行**，未执行项明确标注。

## 1. 环境

| 角色 | 机器 | 状态 |
|---|---|---|
| 云中心 | 腾讯云 `43.138.213.197`（Ubuntu 24.04, Node 20.20.2） | SSH 可用；已建隔离测试区 `/srv/memhub` 与 `/home/ubuntu/memhub-e2e` |
| 成员 A | 当前 Windows（`E:\009workspace\dsh\agent-memory-hub`） | 已接入 |
| 成员 B | 独立 Windows 电脑 | **待用户提供公钥**（本轮先用本机临时 Bob 账号模拟） |

云上 **没有改动** 既有业务 hub `/home/ubuntu/memory-hub`（3 条条目，GitHub origin 不变）；
测试使用独立 `/srv/memhub` 和 `/home/ubuntu/memhub-e2e`，memhub 0.1.71 安装在
`/home/ubuntu/memhub-e2e/prefix`（不覆盖 `/usr/bin/memhub` 的 0.1.19）。

## 2. 拓扑（ADR-0034）

```
/srv/memhub/central.git          中心权威：department + groups + projects
/srv/memhub/personal/alice.git   个人层（alice 700）
/srv/memhub/personal/bob.git     个人层（bob 700）
云用户 alice / bob，各自 SSH key；central 走组 memhub 可写，分支合并审核
```

## 3. 已执行并通过

### 3.1 部门层

1. 云端 admin hub `central-admin` 初始化，`sync init --remote /srv/memhub/central.git`。
2. `memhub propose --input` 带 `department: true` → `scope: department`；
   `inbox approve` → `knowledge/department/knowledge/KNO-000001.md`。
3. `sync push` 到 central master。
4. 成员 B `sync pull` 后 `memhub search "department status page"` 命中，`scope.level=global`。

### 3.2 团队层

1. A 建 `team: team-ops` 提案 → `PRC-000001`，落 `knowledge/groups/team-ops/process/`。
2. `sync push --branch alice/team-ops` → central 分支。
3. 云端 admin `git fetch/merge --ff-only` → master；central tree 同时含
   `department/` 与 `groups/team-ops/`。
4. B `sync pull` 后：
   - 不带 `--team` 搜索 502 → **0 命中**；
   - 带 `--team team-ops` → 命中 `PRC-000001`（score 2.792）。
5. B 追加 `PRC-000002`，推 `bob/team-ops`；admin 合并后 central 含两条团队条目。

### 3.3 个人层

1. A `personal init --remote memhub-alice:/srv/memhub/personal/alice.git`；
   写 `private:true` → `knowledge-private/knowledge/KNO-000001.md`；`personal sync`。
2. 第二台 Alice 模拟机 `personal init/sync` 同一仓 → 私有条目出现并可检索
   （多机个人协同通过）。
3. B 使用 `personal/bob.git` 写自己的私有条目；B 搜索 Alice 私有内容 **0 命中**。
4. central tree **无** `knowledge-private/`；Alice 账号读取 Bob 个人仓被 OS 权限拒绝。

### 3.4 账户隔离

- 云上 `alice` / `bob` 独立用户；个人仓 owner 700。
- 初始 key 因 CRLF 与密码锁定认证失败，已改用 LF `authorized_keys` + 解锁账号；
  `safe.directory` 配到两个成员账号。
- **真实独立电脑尚未接入**（见 §5）。

### 3.5 中心仓写入闸门（pre-receive）

安装 `scripts/federation/pre-receive` 到 `/srv/memhub/central.git/hooks/pre-receive`：

- Bob 直接 `push --force master` → `direct push to master denied`；
- Bob 推 `bob/dept-test` 且包含 `knowledge/department/` → `department tier is administrator-maintained`；
- Bob 正常 `bob/team-ops` 分支 → 允许，管理员合并；
- 新分支以 master 为 base 时只比较 merge-base..new，避免把继承来的 department 层误判为“修改部门层”；
- `knowledge-private/`、`.git-personal/` 路径 → 拒绝。

### 3.6 冲突/回滚

A、B 各自从 master 建分支修改同一条 `PRC-000001.md` 并推送。管理员合并 A 分支
fast-forward 后合并 B 分支 → git 报 `CONFLICT (content)`；`git merge --abort`
恢复，未产生静默覆盖。当前策略是显式冲突交人工，管理员解决或退回对应分支。
本次测试后管理员已 reset 回 `origin/master`。

回滚实机：管理员对团队条目 `PRC-000002` 执行 `git revert` 并 push，Bob 在 master
上 `sync pull` 后该文件从工作树消失（索引仍保留另一条 502 条目）；再 `revert`
恢复并 push，Bob 再 pull 后文件回来。回滚是显式中心历史操作，不自动改写成员本地。

### 3.7 故障降级

`memhub sync pull --remote <不存在的路径>` 返回 `ok:false`，本地部门/团队条目仍在，
索引不受影响；不会静默覆盖。回滚通过中心 git 的显式 revert/历史恢复，不自动改写。

### 3.8 管理视图

`GET /api/federation/status` 与面板「设置 → 三级协同」返回个人/团队/部门/项目计数、
中心仓与个人仓 remote；`memhub sync status --json` 同样带 `federation` 字段。

## 4. 本轮发现并修复的真缺陷

| # | 缺陷 | 修复 |
|---|---|---|
| 1 | 空 hub `sync pull` 无 upstream，报 “no tracking information” | pull 统一 `fetch <remote> <branch>` + rebase/reset，不再依赖 `git pull` |
| 2 | `sync push --remote` 只影响 pre-pull，最终仍推 origin | push 使用 `remote ?? origin`；显式 URL 不 `-u` |
| 3 | `personal sync` 的 `.git-personal/` 被主 git `add -A` 提交，随团队分支泄漏到 central | init 模板加 `.git-personal/`；`personal init/sync` 与 `sync` 升级旧 hub、`git rm --cached` 清理；测试锁定 |
| 4 | 部门层无法通过 CLI 提案 | `propose --input` 支持 `department:true` / `--department`；MCP/DSH `memory_propose` 同步加 `department` |
| 5 | pre-receive 把新分支整棵树当“改动”，正常团队分支因继承 department 被拒 | 新分支比较 `merge-base(master,new)..new`，只检查实际改动 |

## 5. 待完成（独立电脑）

用户已回传真实 Bob 公钥（`SHA256:t3v2bDez6qJ1uaE5rWdgcHQ7t+67D4XLQCFOEhSn3kw`），已写入云端
`/home/bob/.ssh/authorized_keys`，替换测试 key。云端脚本与 tarball 已放在
`/srv/memhub/dist/`。等待独立电脑执行 onboarding 并回传输出：

```powershell
$key = "$env:USERPROFILE\.ssh\amh_bob_ed25519"
scp -i $key bob@43.138.213.197:/srv/memhub/dist/bob-onboarding.ps1 "$env:TEMP\bob-onboarding.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\bob-onboarding.ps1"
```

然后运行 `verify-bob.ps1` 并把 `C:\memhub\bob\federation-evidence.json` 发回。

**第二次脚本预检（通过）**：reset Bob 个人仓后完整重跑 onboarding + verify：
`counts={personal:0,team:2,department:1}`，部门可见、团队默认隐藏、`--team` 可见、
私有不可见、central 干净。预检后临时 key/hub 已清理，云端 `bob` 只保留用户真实公钥。

**个人仓语义修正**：personal mirror 之前把共享 `knowledge/` 也提交，导致新机器
“本地共享历史与个人仓历史无关”而 merge 失败。现在 personal 仓只携带
`knowledge-private/`；共享层走 central。旧个人仓需要重置/迁移（测试 Bob 个人仓已重置）。

**第一次真实 Bob 证据（失败）**：独立电脑回传
`federation-evidence.json`（保存为 [federation-evidence-bob-20261129.json](federation-evidence-bob-20261129.json)）：
remotes 已写入，但 `counts` 全 0、`departmentVisible=false`、
`teamVisibleWithFlag=false`。说明 onboarding 在 `sync pull`/`personal sync` 失败后仍继续
（旧脚本未检查退出码）。已修 onboarding 为 fail-fast，并修正 SSH HostKeyAlias
（scp 用 IP、git 用 alias 导致 host key 校验失败的可能）与 personal 仓共享层污染。


**脚本预检**：在本机用临时 Bob key 完整跑过 onboarding + verify，得到
`departmentVisible=true / teamHiddenWithoutFlag=true / teamVisibleWithFlag=true /
alicePrivateHidden=true / centralHasNoPersonalState=true`，证明脚本本身可用。
预检后临时 key、临时 hub 已清理，云端 `bob` 只保留用户的真实公钥。这只是
脚本预检，**不能替代独立电脑的真实三节点证据**。


## 6. 结论

- **单中心 + 每人个人仓**的三级链路已在云服 + 本机跑通；
- 团队层可见性（默认不可见、`--team` 可见）与个人层物理隔离通过；
- 双仓方案被证伪并记录在 ADR-0034；
- 测试：core 277、host 26；
- 独立电脑是剩余验收项，不能宣称三机全部完成。















