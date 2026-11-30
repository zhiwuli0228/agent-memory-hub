# 远程仓库、组与凭据管理

## 数据位置

```text
records/federation.json          组、远程 URL、角色、自动同步配置（gitignored）
records/federation-secrets.json  账号/Key 的 AES-256-GCM 密文（gitignored）
records/.federation.key          本机随机密钥（gitignored，0600）
```

账号和 Key 不会出现在 `federation.json`；面板列表只显示掩码。
「复制账号明文 / 复制 Key 明文」调用本机 loopback API 临时解密，不会把明文写入配置。

## 组

默认组：

```text
personal / team / department / backup
```

可以为远程仓库选择组，也可以新增自定义组；组用于配置归类，不改变 Git 的 scope。
远程角色（central / personal / backup）决定它能否被设为当前中心/个人仓。

## 自动同步

面板「设置 → 远程仓库与凭据」：

- 开启/关闭自动同步；
- 间隔默认 300 秒；
- 「立即同步」触发一次；
- 自动同步默认只做 **pull**；不会强制覆盖 diverged 本地分支；
- 开启「GitHub 备份推送」（`autoSync.pushBackup`）后，每个同步周期与每次审核入库/更新后会把 `master` 推到 **role=backup** 的远端（当前为 GitHub `memory-hub-data`）。备份推送由管理员统一开启，成员默认关闭。

本地仍是缓存/工作副本，远程失败不阻塞本地检索、审批和编辑。

## API

```text
GET  /api/federation/remotes
POST /api/federation/remotes
POST /api/federation/remotes/:id/reveal
POST /api/federation/remotes/:id/active
DELETE /api/federation/remotes/:id
POST /api/federation/groups
POST /api/federation/auto-sync
POST /api/federation/sync
```

`reveal` 返回明文，仅用于本机复制操作；不要把该响应转发到日志或远端。
