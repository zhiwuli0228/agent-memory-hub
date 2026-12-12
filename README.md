# agent-memory-hub

> **Agent memory bridge** — local-first, human-approved, file-native long-term memory for AI coding agents.
>
> One local service. Every agent shares it. Claude Code, Codex, opencode, gemini-cli, DSH — anything that speaks MCP or a shell.

## 来源注明（Innersource）

本项目是作者**个人项目的自我内源化**：源码由本人开发并首发于个人 GitHub 仓库，2026-12-12 完整迁移至华为内源 CodeHub（保留全部提交历史与发布 tag）。

- **GitHub 原仓（上游来源，npm 发布渠道）**：<https://github.com/zhiwuli0228/agent-memory-hub>
- **华为内源仓（本仓）**：<https://open.codehub.huawei.com/innersource/dv-plugin_G/agent-memory-hub>
- 版权与全部提交署名均归属原作者 **zhiwuli0228**（lizhiwu），MIT 许可证不变；`package.json` 的 `repository` 元数据继续指向 GitHub 原仓。本仓包含两个交付物：通用跨宿主工具 `agent-memory-hub`（本仓根目录）与 DSH 包皮适配版 `dsh-agent-memory-hub`（`host/dsh/`）。
- **内源 npm 包**（华为内网）：`@digitalview/agent-memory-hub`、`@digitalview/dsh-agent-memory-hub`。内源版本线从 **1.0.0** 起步（1.0.0 内容对应上游 npm 1.0.7），此后独立递增，与上游版本号不要求同步。安装：`npm i -g @digitalview/agent-memory-hub`（DSH 包为插件包，经 npm 安装后按 `host/dsh/README.md` 接入）；发布：`node scripts/publish-digitalview.mjs --version x.y.z`。

## It is

- **Local-first** — your memory lives in plain Markdown files you own (`knowledge/`), versioned in `history/`, git-friendly. No cloud required. No black-box database.
- **Human-approved** — agents can *propose* memories; only you can commit them. Every stored fact is traceable: who approved it, when, and from which conversation.
- **File-native** — Markdown + YAML frontmatter + JSONL ledger. Open it, diff it, grep it, back it up with git.
- **Cross-host by design** — one MCP server + one CLI (`memhub`) + one optional local dashboard, all backed by the same files. Register once, every agent shares the same memory.
- **Scoped** — project → domain → global knowledge hierarchy with ancestor-chain search. Each agent sees exactly the layers it should.
- **Scheduled distillation** — a configurable schedule (quiet-window, model, scope, thresholds) turns recent events into a review batch; a separate 蒸馏审核 queue keeps batch review apart from everyday proposals. See [ADR-0031](docs/01-architecture/decisions/ADR-0031-scheduled-distillation.md).

## Install

**DSH plugin** (DeepSeek Harness users):

```
install_bundle dsh-agent-memory-hub
```

Tool surface: 9 `memory_*` tools (search / get / status / propose / preflight / cite / close-task / dejavu / distill). Runtime is **zero-network** — a dead remote never degrades your host. Details: [host/dsh/README.md](host/dsh/README.md) · [部署对接指南](docs/03-usage/memory-hub-deployment.md).

## Memory root (global) — zero-config, or set it explicitly

The hub root is **one global directory**, not per-session and not a distillation setting:
every tool, the dashboard, and every scheduled batch read/write the same root.

Resolution order (ADR-0032): `config.root` → `$MEMHUB_ROOT` → nearest initialized hub at or
above the host cwd → `~/mem-hub`. The plugin initializes the resolved root on first
activation (`autoInit` default true), so a fresh install works without any CLI. Set
`autoInit: false` to keep it read-only.

**DSH:** Settings → Plugins → Agent Memory Hub (bundle) → the **记忆中枢** plugin row →
**Configure**. Set `root` to an absolute path, e.g. `D:\mem\my-hub`; `panelPort`,
`toolConflict`, `autoInit`, and `distillSchedule` live on the same page. The row
configuration is global (one hub for all sessions). DSH-only installs need no `memhub` CLI;
only non-DSH hosts need it (`npm i -g agent-memory-hub` or `npx agent-memory-hub`).

The dashboard exposes the same value at **Settings (top-level tab) → 记忆根目录（全局）**;
migration is there too, not under Distillation.

**One-click migration (dashboard):** Settings → 记忆根目录（全局）→ new absolute path →
**迁移并切换**. It copies and verifies the whole hub, updates the DSH plugin `root`, then
reloads; the old directory is kept as a backup.

**CLI (non-DSH hosts; install it first):**

```sh
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub   # copy + verify, keep old
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub --move  # delete old after verify
```

After migration point every other host at the new path with `memhub mcp --root <new>` or
`memhub install <host> --root <new>`. Prefer per-command `--root`; do **not** set a
machine-wide `MEMHUB_ROOT` — it is only a legacy fallback and ignored whenever the DSH
plugin has an explicit `root`.
Full guide: [docs/03-usage/configure-root-and-migrate.md](docs/03-usage/configure-root-and-migrate.md).

**Not on DSH?** The same batch runs on multica / cron / CI through `memhub mcp` or `memhub distill prompt` — see [portable-scheduler.md](docs/03-usage/portable-scheduler.md).

**CLI / MCP server** (Claude Code, OpenCode, Codex, gemini-cli, any MCP host):

```sh
npm i -g agent-memory-hub
memhub mcp --root <hub>       # register in any MCP client
memhub extract material       # scheduled-extraction material for any workflow platform
memhub distill due            # exit 0 when a scheduled distillation run is owed
memhub distill prompt         # self-contained task prompt for multica / cron / CI
memhub propose --input p.json # create PENDING candidates (no MCP required; never commits)
memhub publish                # publish approved entries to your team's memory-hub API (ADR-0015)
```

**Team memory-hub service**: implement or deploy [docs/02-spec/memory-hub-api-v1.md](docs/02-spec/memory-hub-api-v1.md) (reference server included: `examples/memory-hub-server.mjs`).

## Status

🚧 **Under active development** (this repo was founded 2026-11-15). The stable, working edition of the same memory format is [`dsh-memory-hub`](https://www.npmjs.com/package/dsh-memory-hub) (DSH plugin, v0.8.x). `agent-memory-hub` generalizes it into a standalone cross-host service; the first stable release targets **0.1.0**.

## Design principles

Four invariants (see [AGENTS.md](AGENTS.md)):

1. Files are the authority, not a cache.
2. Humans approve; agents propose. Never self-commit.
3. Plain text only — readable, diffable, migratable.
4. Zero network by default.

Eight day-zero architecture decisions in [docs/01-architecture/decisions/ADR-0001-day-zero-principles.md](docs/01-architecture/decisions/ADR-0001-day-zero-principles.md).

## Roadmap

| Step | Deliverable |
| --- | --- |
| 1 ✅ | Repo skeleton, invariants, format contract tests |
| 2 | `core` — storage, retrieval (BM25), workspace pyramid registry |
| 3 | `transport` — MCP stdio + CLI, re-verified on four hosts |
| 4 | Approval + ledger + local dashboard (`memhub serve`) |
| 5 | Injector / extractor first-class commands (`memhub pack / hook / extract`) |

## License

MIT
