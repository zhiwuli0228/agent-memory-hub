import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

describe('dsh client surface (client.js)', () => {
  it('registers a sidebar entry and its keyed central panel', () => {
    expect(src).toContain("inject('sidebar.panellist'")
    expect(src).toContain("inject('main'")
    expect(src).toContain("name: 'main'")
    expect(src).toContain("key: PANEL_ID")
  })

  it('embeds the serve console over loopback only and guides when it is down', () => {
    expect(src).toContain('http://127.0.0.1:7777')
    expect(src).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/) // zero non-loopback endpoints
    expect(src).toContain('memhub serve')
    expect(src).toContain('iframe')
    expect(src).toContain('setInterval') // auto-retry lights the panel up
  })

  it('learns the console URL from the host instead of assuming a fixed port', () => {
    // The adapter publishes `globalThis.__MEMHUB_PANEL_BASE__` because
    // panelPort is configurable; a hardcoded probe made the panel permanently
    // offline as soon as anything but 7777 was configured (ADR-0032).
    expect(src).toContain('__MEMHUB_PANEL_BASE__')
    expect(src).toMatch(/typeof injected === 'string'/)
  })

  it('keeps the iframe mounted through a slow host (batch approve → probe timeout)', () => {
    // A batch approval blocks the host for seconds (git commits + writes). The
    // panel probe must not treat that single slow reply as "offline" and unmount
    // the console: once online, the iframe stays, with a reconnect banner.
    expect(src).toContain('reconnecting')
    expect(src).toContain('everOnline')
    expect(src).toContain('刷新面板')
    expect(src).toMatch(/AbortSignal\.timeout\(8000\)/)
  })

  it('is a module-loader factory with a slots-only injection and cleanup-safe polling', () => {
    expect(src).toContain('window.__ModuleLoader__.load')
    expect(src).toContain('id, factory: pluginFactory')
    expect(src).toContain("inject: ['slots']")
  })

  it('detects its package id from the loader URL instead of hardcoding it', () => {
    // The client module system registers packages by package name; one
    // hard-coded id breaks every renamed (scoped) distribution. The bundle
    // registers under every distribution name (duplicates from a replayed
    // bundle are tolerated), and the row-config key is registered per
    // candidate (`<package>#<row id>`).
    expect(src).toContain('const MODULE_IDS = [')
    expect(src).toContain("'dsh-agent-memory-hub',")
    expect(src).toContain("'@digitalview/dsh-agent-memory-hub',")
    expect(src).toContain('document.currentScript')
    expect(src).toContain('client\\.js(?:[?&]|$)')
    expect(src).toContain('for (const id of MODULE_IDS) {')
    expect(src).toContain('`${id}#${ROW_ID}`')
  })
})
