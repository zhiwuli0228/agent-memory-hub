# agent-memory-hub

> **Agent memory bridge** — local-first, human-approved, file-native long-term memory for AI coding agents.
>
> One local service. Every agent shares it. Claude Code, Codex, opencode, gemini-cli, DSH — anything that speaks MCP or a shell.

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

## Memory root (global) — set it explicitly

The hub root is **one global directory**, not per-session and not a distillation setting:
every tool, the dashboard, and every scheduled batch read/write the same root.

**DSH:** Settings → Plugins → Agent Memory Hub (bundle) → the **记忆中枢** plugin row →
**Configure**. Set `root` to an absolute path, e.g. `D:\mem\my-hub`; `panelPort`,
`toolConflict`, and `distillSchedule` live on the same page. The row configuration is
global (one hub for all sessions). **DSH-only installs need no `memhub` CLI**: if `root`
points at a missing or empty directory, the plugin creates the hub template on activation;
a non-empty directory without `hub.yaml` is refused rather than overwritten.

If the CLI is installed (`npm i -g agent-memory-hub`), you can also initialize explicitly:

```sh
memhub init --root D:\mem\my-hub
```

The dashboard exposes the same value at **Settings (top-level tab) → 记忆根目录（全局）**;
migration is there too, not under Distillation. If `root` is empty the legacy fallback is
`$MEMHUB_ROOT` → current working directory; an uninitialized path disables the tools with
a clear log instead of silently moving the hub.

**One-click migration (dashboard):** Settings → 记忆根目录（全局）→ new absolute path →
**迁移并切换**. It copies and verifies the whole hub, updates the DSH plugin `root`, then
reloads; the old directory is kept as a backup.

**CLI (DSH or any other tool):**

```sh
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub   # copy + verify, keep old
memhub migrate --from D:\mem\old-hub --to D:\mem\new-hub --move  # delete old after verify
```

After migration point every other host at the new path with `memhub mcp --root <new>` or
`memhub install <host> --root <new>` (the CLI is only for non-DSH hosts; install it with
`npm i -g agent-memory-hub`, or use `npx agent-memory-hub`). Prefer per-command `--root`;
do **not** set a machine-wide `MEMHUB_ROOT` — it is only a legacy fallback and ignored
whenever the DSH plugin has an explicit `root`.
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
