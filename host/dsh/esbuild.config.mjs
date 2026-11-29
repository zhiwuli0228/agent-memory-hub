import esbuild from 'esbuild'
import { readFileSync } from 'node:fs'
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
