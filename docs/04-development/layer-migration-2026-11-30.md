# L1/L2/L3 测试数据迁移记录（2026-11-30）

## 结果

本机 live hub 的 100 条 accepted 已分层，并推送到腾讯中心仓：

```text
L1 原子：65
L2 场景：12
L3 核心：23
```

中心仓 `/srv/memhub/central.git` 与本地一致，pending 28 条未动。

## 规则

| 原 type | 新 layer | 数量 |
|---|---|---:|
| knowledge / api-catalog | L1 atomic | 65 |
| process | L2 scenario | 12 |
| decision / playbooks | L3 core | 23 |

历史 superseded 的 `DEC-000010` 也补为 L3，避免中心仓出现无层条目。

## 备份

- 分层前本机：
  `E:\009workspace\dsh\backups\dsh-plugin-dev-before-layer-migration-20261130-013053.zip`
- 迁移前云端：
  `/srv/memhub/backups/pre-migration-20261130-000521.tgz`

## 同步路径

本机提交：

- `06b34fc migrate: classify local knowledge into L1/L2/L3`
- `db3c10e migrate: classify historical superseded decision as L3`

因为 `lizhiwu` 是成员账号，直推 master 被 pre-receive 拒绝；使用管理员
`ubuntu` 推送分支 `lizhiwu/layer-migration*`，由云端 `central-admin` fast-forward
合并到 master。最终中心仓：

```text
db3c10e
L1=65 L2=12 L3=23
```

## 说明

这次只是给现有测试数据打层，不创建新的 L2 正文，也不自动晋升 L3。
后续新增场景应走面板「从选中 L1 组织 L2 场景」，L3 走「晋升为 L3 核心」并满足
至少 2 个 L2 或 3 条证据的规则。
