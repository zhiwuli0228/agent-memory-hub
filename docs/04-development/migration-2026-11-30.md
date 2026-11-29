# 2026-11-30 全量迁移记录（开发环境）

## 结论

开发环境已从旧的 GitHub 单仓模式迁到腾讯云三级仓：

- 本机 live hub：`E:\009workspace\dsh\dsh-plugin-dev`
- 中心仓：`memhub-lizhiwu:/srv/memhub/central.git`
- 个人仓：`memhub-lizhiwu:/srv/memhub/personal/lizhiwu.git`
- 个人云账号：`lizhiwu`（UID 1005，`memhub` 组；独立 SSH key）
- 旧 GitHub：`git@github.com:zhiwuli0228/memory-hub-data.git` 改名为 `backup`
- 本地：100 条 accepted；28 条 pending 继续留在本地

## 迁移前备份

- 本机：`E:\009workspace\dsh\backups\dsh-plugin-dev-before-migration-20261130-000511.zip`
- 云端：`/srv/memhub/backups/pre-migration-20261130-000521.tgz`（含
  `/home/ubuntu/memory-hub`、旧 `central.git`、`personal/`）

## 数据来源与处理

| 来源 | 条目 | 处理 |
|---|---|---|
| 本机 live hub | 97 accepted | 全量推入新 central（保留原有 ID） |
| 云 `/home/ubuntu/memory-hub` | 3 accepted | 导入新 central，冲突 ID 重编号 |
| 旧 `/srv/memhub/central.git` | 3 测试条目 | 归档为 `/srv/memhub/archive/central-dev-.git`，不合并 |
| 本机 private | 0 | 个人仓当前为空，已建好 `lizhiwu` 个人仓 |
| pending | 28 | 留在本机，未推中心仓 |

云 3 条 ID 映射：

- `PRC-000001` → `PRC-900001`（team-frontend）
- `PRC-000002` → `PRC-900002`（team-frontend）
- `DEC-000001` → `DEC-900001`（department）

## 验证

- 本机 `status`：`acceptedCount=100`、`pendingCount=28`
- `federationStatus`：个人 0、团队 2、部门 20、项目 78
- `PRC-900001`、`DEC-900001` 可检索
- central 树 130 个文件，无 `knowledge-private/`、`.git-personal/`
- 个人仓 `lizhiwu.git` 为 bare，owner `lizhiwu`，700
- 本地 `origin` → `memhub-lizhiwu:/srv/memhub/central.git`
- 本地 `personal-remote` → `memhub-lizhiwu:/srv/memhub/personal/lizhiwu.git`
- 本地 `backup` → GitHub `memory-hub-data`

本地领先中心 1 个 commit，是仅本机的 `hub.yaml`/`.gitignore` 配置提交
（personal-remote 与 `.git-personal/`），不应推给中心仓。

## 未处理

- `/home/ubuntu/memory-hub` 原目录保留，未删除；其 3 条已导入，但该 hub 自身
  仍指向 GitHub `memory-hub`。
- 旧测试中心仓、Alice/Bob 测试个人仓保留归档，不再作为主链路。
- 第三台独立电脑仍由用户自行执行 onboarding/verify。
