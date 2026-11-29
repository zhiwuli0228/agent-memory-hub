# 腾讯云中心仓 Web 查看（Gitea）

## 是什么

云服务器 `43.138.213.197` 上运行了一个 Gitea 容器：

```
容器：memhub-gitea
端口：127.0.0.1:3000 / 0.0.0.0:3000
仓库：lizhiwu/central
数据：/srv/memhub/gitea
```

它**不是中心仓权威**。权威仍是：

```
/srv/memhub/central.git
```

Gitea 里的 `lizhiwu/central` 是只读查看副本，由中心仓的 `post-receive` 钩子在每次
push 后同步。中心仓的 URL、分支审核、pre-receive 权限规则都不变。

## 访问方式

云服务器安全组当前没有放行 3000；直接访问
`http://43.138.213.197:3000` 会超时/502。

在 Windows 上开一个 SSH 隧道：

```powershell
ssh -N -L 3000:127.0.0.1:3000 lizhiwu@43.138.213.197
```

保持这个窗口开着，然后浏览器打开：

```
http://127.0.0.1:3000/lizhiwu/central
```

登录账号：`lizhiwu`  
密码：见本次对话中提供的临时密码；登录后建议立刻修改。

如果以后在腾讯云安全组放行 3000，也可以直接把 Gitea
`ROOT_URL` 改回 `http://43.138.213.197:3000/`，用公网链接访问。

## 面板展示

`hub.yaml`：

```yaml
central-web: http://127.0.0.1:3000/lizhiwu/central
```

面板「设置 → 三级协同」会显示「中心仓 Web 管理」链接；也可在「手动配置远程仓库」
里修改这个链接。

## 同步

中心仓 `/srv/memhub/central.git/hooks/post-receive` 会把
`refs/heads/*` 推到 Gitea。Gitea 是只读查看；不要把它当权威仓库写入。
