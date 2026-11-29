/**
 * Minimal structural types for the DSH host surface the adapter touches.
 * Declared here (not imported from the host SDK) so the adapter has zero
 * host dependencies at build time — the host provides these capabilities.
 *
 * Hub-root resolution lives here too: it is the one piece of host glue whose
 * failure mode is invisible in the GUI (a wrong root disables every tool AND
 * the embedded console), so it is kept small, pure, and unit-tested.
 */

import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isHubInitialized } from 'agent-memory-hub'

/** Honest fallback when nothing else names a hub: `memhub install` uses the same default. */
export const DEFAULT_HUB_DIR = 'mem-hub'

export interface ContentBlock {
  type: 'text'
  text: string
}

export interface ToolOutput {
  schema: Record<string, unknown>
  render: (args: unknown, value: unknown) => ContentBlock[]
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** Host contract: every tool declares its output shape + renderer. */
  output: ToolOutput
  isConcurrencySafe?: () => boolean
  execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown> | unknown
}

export function renderJson(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

export interface HostContext {
  tools: {
    get(name: string): ToolDefinition | undefined
    register(tool: ToolDefinition): () => void
  }
  /**
   * systemPrompt service (declared via `inject`). context() registers a
   * dynamic tail message; DSH materializes it as a user-role tail and only
   * re-appends when the rendered text changes. Missing in bare hosts —
   * registration is wrapped in try/catch at the call site.
   */
  systemPrompt?: {
    context(options: {
      name: string
      order?: number
      text(context: { agent?: { session?: { header?: { cwd?: string } } } }): string
    }): () => void
  }
  /** Optional service lookup (schedule, sessionController, ...). */
  get?(name: string): unknown
  /** Loader fiber of this plugin row; used to persist the root via configEditor. */
  fiber?: { entry?: unknown }
  /** Cordis event subscription; used for `agent/created` model binding. */
  on?(name: string, listener: (...args: unknown[]) => unknown): () => void
  /** Cordis optional-injection: run `callback` once the dependency is ready. */
  inject?(deps: string[], callback: (ctx: HostContext) => void): void
  /** Runtime skill registry (skills service). */
  skills?: {
    register(skill: {
      name: string
      description: string
      whenToUse?: string
      content: string
      source?: string
      invocation?: { modelInvocable: boolean; userInvocable: boolean }
    }): () => void
  }
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
  effect?(dispose: () => () => void, name?: string): void
  /**
   * Root-context event subscription (cordis `ctx.on`). The Web carrier emits
   * `webserver/index-inject` for every page render; the adapter pushes the
   * console URL there so the client panel does not have to hardcode a port.
   * Absent in headless hosts — the client then falls back to 127.0.0.1:7777.
   */
  on?(
    event: 'webserver/index-inject',
    listener: (table: IndexInjectionRow[]) => void,
  ): (() => void) | void
}

/** The one index row shape the adapter contributes: a `globalThis` value. */
export interface IndexInjectionRow {
  kind: 'global'
  name: string
  value: unknown
}

/** `globalThis` key carrying the console base URL (`http://127.0.0.1:<port>`). */
export const PANEL_BASE_GLOBAL = '__MEMHUB_PANEL_BASE__'

export interface AdapterConfig {
  /**
   * Hub root directory. Empty/missing falls back to `$MEMHUB_ROOT`, then the
   * nearest initialized hub at or above the process cwd, then `~/mem-hub`.
   */
  root?: string
  /**
   * Create the resolved hub when it does not exist yet (default true). The
   * plugin is useless without a hub, and a silent "nothing happens" was the
   * reported failure mode: the console never started and the GUI panel only
   * showed an offline screen. Set false to keep the adapter read-only — it
   * then stays disabled until `memhub init --root <root>` has run.
   */
  autoInit?: boolean
  /**
   * What to do when a tool name is already registered (host or another
   * plugin — e.g. the predecessor dsh-memory-hub): 'skip' (default) drops
   * ours and keeps the existing one; 'suffix' renames ours to `<name>__amh`.
   */
  toolConflict?: 'skip' | 'suffix'
  /**
   * Panel HTTP port (ADR-0012). Defaults to 7777, or $DSH_AMH_PANEL_PORT.
   * Multiple DSH profiles (e.g. desktop + web on the same machine) must not
   * share the port — configure a distinct value per profile. `0` asks the OS
   * for a free port; the client panel then learns the real URL from the
   * `__MEMHUB_PANEL_BASE__` global the adapter publishes.
   */
  panelPort?: number
  /**
   * Mirror the hub's `config/distill.json` into a DSH schedule task. Default
   * true; set false to keep the host passive and drive `memhub distill due`
   * from an external scheduler (cron / CI / a workflow platform).
   */
  distillSchedule?: boolean
}

/** Minimal Agent shape for model binding on scheduled distill sessions. */
export interface AgentModelHandle {
  select(selection: { provider: string; model: string; reasoningEffort?: string }): void
}

export interface AgentLike {
  readonly id: string
  readonly model?: AgentModelHandle
  readonly session?: { header?: { cwd?: string } }
}

/** Injectable process facts, so root resolution is testable without touching the real home. */
export interface RootResolutionDeps {
  cwd?: string
  home?: string
  env?: NodeJS.ProcessEnv
}

/**
 * The nearest directory at or above `start` that holds an initialized hub.
 * A DSH host process serves many Sessions with different working directories,
 * so a hub is discovered from the process cwd only when one is already there —
 * this never creates anything and never guesses a project directory.
 * @param start - directory to begin at; relative paths resolve against the cwd.
 * @returns the hub root, or undefined when no ancestor is initialized.
 */
export function findInitializedHub(start: string): string | undefined {
  let dir = resolve(start)
  for (;;) {
    if (isHubInitialized(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Resolve the hub root: explicit config → `$MEMHUB_ROOT` → nearest initialized
 * hub at or above the cwd → `~/mem-hub`. The last step is a *candidate*, not a
 * guarantee: it is returned even when absent so the caller can create it
 * (see `autoInit`).
 * @param config - the loader row's config.
 * @param deps - override process facts (tests).
 * @returns an absolute-ish hub directory; never empty.
 */
export function resolveHubRoot(config?: AdapterConfig, deps: RootResolutionDeps = {}): string {
  const explicit = config?.root
  if (explicit !== undefined && explicit !== '') return explicit
  const env = deps.env ?? process.env
  const fromEnv = env['MEMHUB_ROOT']
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const found = findInitializedHub(deps.cwd ?? process.cwd())
  if (found !== undefined) return found
  return join(deps.home ?? homedir(), DEFAULT_HUB_DIR)
}

/**
 * The diagnostics both the warning and the panel rely on: where the adapter
 * looked, and whether that directory is a hub.
 * @param root - resolved hub root.
 * @returns a one-line explanation for logs.
 */
export function describeHubState(root: string): string {
  return isHubInitialized(root)
    ? `hub: ${root}`
    : `hub: ${root} (not initialized — expected knowledge/ and records/ledger.jsonl there)`
}

