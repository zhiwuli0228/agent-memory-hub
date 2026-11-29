# 腾讯 Memory Hub 管理入口

## 入口

```
http://43.138.213.197:8125/
```

这是已经在运行的腾讯 Memory Hub Panel，不是新端口：

```
容器：tdai-memory-hub
端口：8125（Panel）、8424（Knowledge Service）
登录：user_key
```

它提供：

- 用户 / 团队 / 成员管理；
- 角色（admin / member / reviewer）；
- API Key；
- Knowledge / Agent / Skill 资产；
- 记忆实例切换。

这符合“一个端口、不同账号登录、用户级授权”的管理方式。

## 与中心仓的关系

中心仓仍是：

```
/srv/memhub/central.git
```

Memory Hub Panel 管理的是腾讯 Memory Hub 自己的用户、团队和知识资产；
它**不会直接浏览裸 Git 中心仓**。两者目前是：

```
Memory Hub Panel（8125）  管理/账号/团队/知识资产
central.git（SSH）         Git 数据同步/审核
```

之前安装的 Gitea（3000）已经移除，不再需要第二个管理端口。

## 面板展示

`hub.yaml`：

```yaml
central-web: http://43.138.213.197:8125/
```

「设置 → 三级协同」会显示这个链接，也可手动修改。

## 后续若要“在 8125 里看中心仓文件”

需要把中心仓作为 Memory Hub 的知识源接入（导入/同步到它的 Knowledge API），
而不是再装一个 Git Web UI。这是下一步集成工作，当前尚未实现。
