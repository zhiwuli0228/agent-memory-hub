# ADR-0034：单中心 git + 每人独立个人仓（云地三级管理）

- 状态：accepted
- 日期：2026-11-29
- 相关：ADR-0019（可见性）、ADR-0023（三级联邦）、ADR-0024（仓内分层）、ADR-0032（DSH root）

## 背景

云地实测先按 ADR-0023 的 `team.git + dept.git` 双仓搭建，发现一个结构性问题：
成员为了读取部门层执行 `sync pull --remote dept.git` 后，本地工作树同时含有
`knowledge/department/` 与 `knowledge/groups/`；下一次向 team 仓 push 会把部门条目
一起带进 team 仓，层级边界失效。双仓要靠额外的“只读镜像/过滤推送”才能成立，
首轮三机测试不值得先引入这层复杂度。

## 决策

**一个中心 git 仓 + 每人一个个人仓**：

```
云端
/srv/memhub/
├── central.git                     ← 中心权威（团队 + 部门 + 项目共享层）
│   └── knowledge/
│       ├── department/<type>/      ← 部门层（scope=global）
│       ├── groups/<team>/<type>/    ← 团队层（scope=domain）
│       └── projects/<workspace>/    ← 项目层（可选）
└── personal/<user>.git             ← 个人层（只含 knowledge-private/）

成员节点
<hub-root>/
├── knowledge/                      ← 从 central.git pull
└── knowledge-private/              ← 只与 personal/<user>.git 同步
    .git-personal/                  ← 个人同步的独立 git dir（必须被 .gitignore 忽略）
```

- **读**：成员 `sync init --remote <central>` → `sync pull`，三个共享层都在本地；
  可见性仍由 `scope` 与调用方声明过滤（`--team` 才看团队层）。
- **写**：成员用 `sync push --branch <user>/<team>` 推分支；中心管理员在云端 admin
  hub 审查后 `git merge --ff-only` 到 master。部门层由管理员维护；分支/合并是
  共享层的审核闸门。中心 bare repo 的 `pre-receive` 钩子
  (`scripts/federation/pre-receive`) 拒绝成员直推 master、拒绝成员改
  `knowledge/department/`、拒绝 `knowledge-private/` 与 `.git-personal/`。
- **个人**：每人独立 SSH 账号 + 独立 `personal/<user>.git`（mode 700）；成员
  `personal init/sync` 只同步 `knowledge-private/`，永不进 central。
- **`.git-personal/` 必须忽略**：它是个人同步的独立 git dir；init 模板已加入
  `.gitignore`，`personal init/sync` 会升级旧 hub 并把历史误跟踪的路径
  `git rm --cached`（本次云测发现并修复）。

## 为什么不是 team/dept 双仓

双仓适合强权限隔离，但成员读部门层会污染团队 push；单仓用目录 + scope + 分支
审核即可满足第一版三级管理。将来需要更强 ACL 时，可在 central 的 server hook
按分支/路径限制，或再引入只读 dept 镜像，而不是让成员在双仓间搬运。

## 后果

- 一个 remote、一个本地树；三级是目录与 scope，不再有跨仓污染。
- 中心权限先靠分支 + 管理员合并；还没做服务端强制 ACL（记录为后续项）。
- personal 仓和 central 仓使用不同 SSH 账号/key；个人层物理隔离。
- 运维：云端 `central.git` 需 `safe.directory`（成员账号）与 group 写权限；
  个人仓 owner 700。
