/**
 * dsh-agent-memory-hub — DSH Web UI surface (client half).
 *
 * Registers a sidebar entry (`sidebar.panellist`) and its central panel
 * (`main`, keyed by the panel id). The panel embeds the `memhub serve`
 * console (inbox + knowledge browser + audit) via iframe on 127.0.0.1:7777
 * — the same local, human-only channel the standalone console uses, so all
 * data and actions keep flowing through one audited API.
 *
 * When `memhub serve` is not running, the panel shows recovery guidance and
 * keeps polling, so it lights up on its own the moment you start the server.
 * No network beyond 127.0.0.1 is touched.
 *
 * The console URL is not assumed: the host adapter publishes it as
 * `globalThis.__MEMHUB_PANEL_BASE__` on every page render, because `panelPort`
 * is configurable. The literal below only covers a host that injects no row.
 */

// Package-id registration set. The DSH client module system registers every
// bundle under its PACKAGE name and the boot graph imports each plugin row by
// that name — one hard-coded id breaks every renamed distribution (the row's
// import finds no factory: "loaded without registering … via
// __ModuleLoader__.load"). There is no reliable runtime way to learn the id
// (document.currentScript is unavailable in the shipped transports), so this
// bundle registers itself under every name a distribution uses. An extra id is
// inert: no graph row references it, so its factory never materializes. A
// missing id is fatal. A renamed fork adds its package name to this list.
// Re-entrancy wrap: DSH re-executes this file as a plain <script> in the SAME
// page global on HMR reloads (plugin enable/disable replay). Top-level
// const/function declarations are hoisted into the page's global lexical
// environment on the first execution; a second execution then fails at script
// declaration time with "Identifier 'ROW_ID' has already been declared" — a
// whole-script SyntaxError that the try/catch around the load calls below can
// never intercept (it fires before any statement runs). The page then reports
// "loaded without registering … via __ModuleLoader__.load". Wrapping every
// declaration in an IIFE gives each execution a fresh function scope, so a
// replay reaches __ModuleLoader__.load and the duplicate-registration catch
// below handles the "already registered" case as designed.
;(() => {
const ROW_ID = 'agent-memory-hub-dsh'
const MODULE_IDS = [
  'dsh-agent-memory-hub',
  '@digitalview/dsh-agent-memory-hub',
]
// Best effort for forks: the loader serves this file from a URL that carries
// the owning package (`…/plugins/??<package>/client.js&rev=…`) whenever the
// page transport exposes document.currentScript.
try {
  const src = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || ''
  const match = /plugins\/\?\?(.+?)\/client\.js(?:[?&]|$)/.exec(src)
  if (match) {
    const fromUrl = decodeURIComponent(match[1])
    if (!MODULE_IDS.includes(fromUrl)) MODULE_IDS.push(fromUrl)
  }
} catch {
  // no readable URL in this execution transport
}

function pluginFactory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'agent-memory-hub-panel'
    const injected = globalThis.__MEMHUB_PANEL_BASE__
    const SERVE_BASE = (typeof injected === 'string' && injected !== '' ? injected : 'http://127.0.0.1:7777')
      .replace(/\/+$/, '')

    function PanelIcon() {
      // Memory-hub mark: a stacked database/disc glyph — reads at 20px.
      return h('svg', {
        viewBox: '0 0 24 24', width: 20, height: 20, 'aria-hidden': true,
        style: { display: 'block' },
      },
        h('ellipse', { cx: 12, cy: 5.5, rx: 7, ry: 2.8, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M5 5.5v6.5c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V5.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M5 12v6.5c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8V12', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('circle', { cx: 17.2, cy: 17.2, r: 3.4, fill: 'currentColor', opacity: 0.9 }),
        h('path', { d: 'M15.6 17.2l1.2 1.2 2-2.2', fill: 'none', stroke: '#fff', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function Panel() {
      // The iframe must survive a transient probe failure. A batch approval
      // runs synchronously in the host process (git commits, writes) and can
      // block longer than the probe timeout; the old version treated that
      // single slow reply as "offline", unmounted the iframe, and the reviewer
      // lost the console mid-approval — the reported "approve → panel crashes".
      // Once online, the iframe stays mounted forever: a failed probe only
      // shows a thin reconnect banner, and the page is kept as-is.
      const [status, setStatus] = React.useState('probing') // probing | online | reconnecting | offline
      const [reloadKey, setReloadKey] = React.useState(0)
      const everOnline = React.useRef(false)
      const tickRef = React.useRef(() => {})

      React.useEffect(() => {
        let alive = true
        const tick = () => {
          // 8s tolerates a short host stall (batch approval); the banner, not
          // an unmount, covers anything longer.
          fetch(`${SERVE_BASE}/api/inbox`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
            .then((r) => {
              if (!alive) return
              if (r.ok) {
                everOnline.current = true
                setStatus('online')
              } else {
                setStatus(everOnline.current ? 'reconnecting' : 'offline')
              }
            })
            .catch(() => {
              if (!alive) return
              setStatus(everOnline.current ? 'reconnecting' : 'offline')
            })
        }
        tickRef.current = tick
        tick()
        const timer = setInterval(tick, 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      if (everOnline.current) {
        return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 480, flex: 1 } },
          status !== 'online'
            ? h('div', { style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                padding: '5px 10px', fontSize: 12, color: '#f0d58a',
                background: 'rgba(210,153,34,.14)', borderBottom: '1px solid rgba(210,153,34,.35)',
              } },
              h('span', {}, '记忆中枢响应较慢（批量批准会短暂占用宿主），正在等待…'),
              h('button', {
                onClick: () => { setReloadKey((k) => k + 1); tickRef.current() },
                style: {
                  padding: '3px 10px', borderRadius: 6, border: '1px solid rgba(210,153,34,.5)',
                  background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: 12,
                },
              }, '刷新面板'))
            : null,
          h('iframe', {
            key: reloadKey,
            src: `${SERVE_BASE}/`,
            title: 'Agent Memory Hub 审核面板',
            style: { width: '100%', height: '100%', minHeight: 480, border: 'none', flex: 1 },
          }))
      }

      return h('div', { style: {
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        gap: 14, padding: 32, height: '100%', minHeight: 480, flex: 1,
        color: 'inherit', font: 'inherit', textAlign: 'center',
      } },
        h('div', { style: { fontSize: 34 } }, PanelIcon()),
        h('div', { style: { fontSize: 16, fontWeight: 600 } }, status === 'probing' ? '正在连接记忆中枢…' : '本地控制台尚未就绪'),
        h('div', { style: { fontSize: 13, opacity: 0.75, lineHeight: 1.7, maxWidth: 460 } },
          `DSH 宿主会自动启动本地控制台（${SERVE_BASE}），重启 DSH 或稍等片刻即可；也可以在任意终端手动运行下面的命令立即启动。每 5 秒自动重试：`),
        h('code', { style: {
          padding: '8px 14px', borderRadius: 8, fontSize: 13,
          background: 'rgba(127,127,127,0.14)', userSelect: 'all',
        } }, 'memhub serve --root <你的hub目录>'),
        h('button', {
          onClick: () => { setStatus('probing'); tickRef.current() },
          disabled: status === 'probing',
          style: {
            marginTop: 6, padding: '7px 18px', borderRadius: 8, border: 'none',
            cursor: status === 'probing' ? 'default' : 'pointer', font: 'inherit', fontSize: 13,
            background: status === 'probing' ? 'rgba(127,127,127,0.2)' : 'rgba(36,123,191,0.9)', color: '#fff',
          },
        }, status === 'probing' ? '连接中…' : '立即重试'),
      )
    }

    /**
     * Row-level configuration page (0.2.1+ `plugins.row.config`).
     *
     * Without this cell the Plugins page has no configure control for the row:
     * the Host Config schema alone is visible to inspect, but the row is not
     * editable in the UI. This is the explicit root-directory entry the user
     * needs on a fresh machine.
     */
    function ConfigCard(props) {
      const form = props.form
      const state = form?.state
      const initial = state?.value ?? {}
      const [draft, setDraft] = React.useState({
        root: typeof initial.root === 'string' ? initial.root : '',
        panelPort: Number.isInteger(initial.panelPort) ? initial.panelPort : 7777,
        toolConflict: initial.toolConflict === 'suffix' ? 'suffix' : 'skip',
        distillSchedule: initial.distillSchedule !== false,
      })
      const [status, setStatus] = React.useState('')

      // Follow a config change made elsewhere (another tab / the entry page).
      React.useEffect(() => {
        const v = form?.state?.value ?? {}
        setDraft({
          root: typeof v.root === 'string' ? v.root : '',
          panelPort: Number.isInteger(v.panelPort) ? v.panelPort : 7777,
          toolConflict: v.toolConflict === 'suffix' ? 'suffix' : 'skip',
          distillSchedule: v.distillSchedule !== false,
        })
      }, [form?.state?.revision])

      if (form === undefined || state === undefined) {
        return h('div', { style: { font: 'inherit', color: 'inherit', opacity: 0.8 } },
          '当前 DSH 版本没有提供配置表单，请升级 DSH 后在插件行上点「配置」。')
      }

      const absolute = (value) => {
        const s = value.trim()
        return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s) || s.startsWith('/')
      }
      const save = async () => {
        const root = draft.root.trim()
        if (root !== '' && !absolute(root)) {
          setStatus('记忆根目录必须是绝对路径（如 D:\\mem\\my-hub 或 /Users/me/mem-hub）。')
          return
        }
        const port = Number(draft.panelPort)
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          setStatus('端口必须是 0–65535 的整数（0 = 系统分配）。')
          return
        }
        setStatus('保存中…')
        try {
          await form.mutate([
            { op: 'set', path: ['root'], value: root },
            { op: 'set', path: ['panelPort'], value: port },
            { op: 'set', path: ['toolConflict'], value: draft.toolConflict },
            { op: 'set', path: ['distillSchedule'], value: draft.distillSchedule },
          ], state.revision)
          setStatus('已保存。插件会按新配置重载；root 必须指向已初始化的 hub。')
        } catch (error) {
          setStatus('保存失败：' + (error && error.message ? error.message : String(error)))
        }
      }

      const row = (label, control, hint) => h('div', { style: { marginBottom: 14 } }, [
        h('div', { key: 'l', style: { fontSize: 13, fontWeight: 600, marginBottom: 5 } }, label),
        control,
        hint ? h('div', { key: 'h', style: { fontSize: 12, opacity: 0.65, marginTop: 5, lineHeight: 1.5 } }, hint) : null,
      ])
      const input = (key, value, onChange, type) => h('input', {
        key, type: type || 'text', value,
        onChange: (e) => onChange(e.target.value),
        style: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 6, border: '1px solid rgba(127,127,127,.35)', font: 'inherit', background: 'transparent', color: 'inherit' },
      })

      return h('div', { style: { font: 'inherit', color: 'inherit', maxWidth: 640 } }, [
        h('div', { key: 't', style: { fontSize: 15, fontWeight: 650, marginBottom: 6 } }, '记忆根目录'),
        h('div', { key: 'd', style: { fontSize: 12.5, opacity: 0.7, lineHeight: 1.6, marginBottom: 16 } },
          '这里的 root 是唯一显式入口；留空才回退到 MEMHUB_ROOT / 当前工作目录。换机器或迁移后请填固定绝对路径。'),
        row('root（绝对路径）', input('root', draft.root, (v) => setDraft((d) => ({ ...d, root: v })), 'text'),
          '例如 D:\\mem\\my-hub；目录不存在时先运行 memhub init --root <路径>。'),
        row('面板端口', input('port', String(draft.panelPort), (v) => setDraft((d) => ({ ...d, panelPort: v })), 'number'),
          '默认 7777；0 = 系统分配；同一台机器多个 DSH profile 必须错开。'),
        row('工具冲突', h('select', {
          key: 'tc', value: draft.toolConflict,
          onChange: (e) => setDraft((d) => ({ ...d, toolConflict: e.target.value })),
          style: { padding: '7px 9px', borderRadius: 6, border: '1px solid rgba(127,127,127,.35)', font: 'inherit', background: 'transparent', color: 'inherit' },
        }, [
          h('option', { key: 'skip', value: 'skip' }, 'skip：保留现有工具'),
          h('option', { key: 'suffix', value: 'suffix' }, 'suffix：注册为 memory_*__amh'),
        ]), '与旧 dsh-memory-hub 插件共存时用 suffix。'),
        row('定时蒸馏', h('label', { key: 'ds', style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 } }, [
          h('input', { key: 'c', type: 'checkbox', checked: draft.distillSchedule, onChange: (e) => setDraft((d) => ({ ...d, distillSchedule: e.target.checked })) }),
          '同步为 DSH schedule 任务（关闭则由外部调度器运行 memhub distill due）',
        ])),
        h('div', { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } }, [
          h('button', { key: 's', onClick: save, style: { padding: '7px 16px', borderRadius: 6, border: 'none', background: '#247bbf', color: '#fff', font: 'inherit', cursor: 'pointer' } }, '保存'),
          status ? h('span', { key: 'st', style: { fontSize: 12, opacity: 0.8 } }, status) : null,
        ]),
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // One entry per candidate package name: the Plugins page keys the row
        // config by `<package>#<row id>` computed from the bundle inventory,
        // so only the key of the actually-installed distribution is claimed;
        // the others sit unclaimed and render nowhere.
        for (const id of MODULE_IDS) {
          ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
            name: 'plugins.row.config',
            key: `${id}#${ROW_ID}`,
          }, ConfigCard))
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 50,
          label: '记忆中枢',
        }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          inject: () => ({}),
        }, Panel))
      },
    }
}

for (const id of MODULE_IDS) {
  try {
    window.__ModuleLoader__.load({ id, factory: pluginFactory })
  } catch {
    // duplicate factory registration: an earlier execution of this same
    // bundle source (initial batch + per-row fallback share one file)
    // already registered it; keep registering the remaining ids
  }
}
})()
// end re-entrancy wrap
