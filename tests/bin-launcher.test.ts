import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { initHub } from '../src/core/hub.js'

describe('bin/memhub.js launcher', () => {
  it('runs the ESM CLI through the npm bin shim (not a silent no-op)', () => {
    const root = mkdtempSync(join(tmpdir(), 'amh-bin-'))
    initHub(root)
    const bin = fileURLToPath(new URL('../bin/memhub.js', import.meta.url))
    const result = spawnSync(process.execPath, [bin, 'status', '--root', root], { encoding: 'utf8', timeout: 20000 })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('hubRoot')
  })
})
