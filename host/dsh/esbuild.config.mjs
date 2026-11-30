import esbuild from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// One source of truth for the distillation skill: the same SKILL.md that
// cross-host agents read is embedded in the bundle and registered at runtime.
const skillPath = fileURLToPath(new URL('../../skills/memory-distill/SKILL.md', import.meta.url))
const skill = readFileSync(skillPath, 'utf8')

await esbuild.build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/index.js',
  external: [],
  sourcemap: true,
  minify: false,
  define: {
    __DISTILL_SKILL__: JSON.stringify(skill),
  },
})
console.log('host/dsh: bundled dist/index.js')

// The unminified printer renders the multi-line PANEL_HTML as a template
// literal with REAL newline characters inside the string (the 0.1.42 class of
// bug — "real newline inside index.js"). Re-serialize it as a JSON-escaped
// string so the built index.js carries no raw line breaks in the panel body.
{
  const file = 'dist/index.js'
  const src = readFileSync(file, 'utf8')
  const marker = 'PANEL_HTML = `'
  const at = src.indexOf(marker)
  if (at === -1) throw new Error('host/dsh: PANEL_HTML template literal not found in bundle')
  const bodyStart = at + marker.length
  let i = bodyStart
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') { i += 2; continue }
    if (c === '`') break
    i++
  }
  if (i >= src.length) throw new Error('host/dsh: PANEL_HTML template literal is not closed')
  const raw = src.slice(bodyStart, i)
  const evaluated = Function('return (`' + raw + '`)')()
  if (typeof evaluated !== 'string') throw new Error('host/dsh: PANEL_HTML did not evaluate to a string')
  const out = src.slice(0, at) + 'PANEL_HTML = ' + JSON.stringify(evaluated) + src.slice(i + 1)
  writeFileSync(file, out)
  console.log(`host/dsh: re-serialized PANEL_HTML as JSON string (${evaluated.length} chars, no raw newlines)`)
}
