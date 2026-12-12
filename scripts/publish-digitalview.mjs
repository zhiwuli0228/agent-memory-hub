#!/usr/bin/env node
// 内源 npm 发布：把 agent-memory-hub 双包以 @digitalview scope 发布到华为 npm 仓
// （cmc.centralrepo Artifactory：读走 product_npm 虚拟仓，发布写 product_npm-local）。
//
// 用法：
//   node scripts/publish-digitalview.mjs --version 1.0.0             # 门禁检查 + 暂存 + 发布双包
//   node scripts/publish-digitalview.mjs --version 1.0.0 --stage-only   # 只暂存核对，不发布
//   node scripts/publish-digitalview.mjs --version 1.0.0 --skip-check   # 跳过门禁，复用已有 dist
//
// 约定：
// - 仓库内 package.json 与 GitHub 上游保持一致（名 agent-memory-hub / dsh-agent-memory-hub）；
//   发布时只在暂存目录改写 name=@digitalview/<原名>，源码不动。
// - @digitalview 版本线独立递增（1.0.0 起步；1.0.0 内容对应上游 npm 1.0.7），与上游版本号不要求同步。
// - 发布前先跑 `npm run check` 与 `npm run check:host`（本脚本默认代跑，--skip-check 跳过）。

import { spawnSync, execSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const READ_REGISTRY = 'https://cmc.centralrepo.rnd.huawei.com/artifactory/api/npm/product_npm/'
const WRITE_REGISTRY = 'https://cmc.centralrepo.rnd.huawei.com/artifactory/api/npm/product_npm-local/'
const SCOPE = '@digitalview'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const version = opt('--version')
const stageOnly = flag('--stage-only')
const skipCheck = flag('--skip-check')
if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error('用法：node scripts/publish-digitalview.mjs --version x.y.z [--stage-only] [--skip-check]')
  process.exit(1)
}

const repoRoot = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

const PACKAGES = [
  {
    dir: '.',
    outName: `${SCOPE}/agent-memory-hub`,
    files: ['dist', 'bin', 'README.md', 'LICENSE'],
  },
  {
    dir: 'host/dsh',
    outName: `${SCOPE}/dsh-agent-memory-hub`,
    files: ['dist', 'client.js', 'cordis.patch.yml', 'locale', 'README.md'],
    selfPatch: true,
  },
]

function run(cmd, cwd, inherit = false) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' })
  if (r.status !== 0) {
    if (!inherit && r.stdout) console.log(r.stdout)
    if (!inherit && r.stderr) console.error(r.stderr)
    throw new Error(`命令失败（exit ${r.status}）：${cmd} @ ${cwd}`)
  }
  return r.stdout || ''
}

function npmView(name, range) {
  const spec = range ? `${name}@${range}` : name
  const r = spawnSync(`npm view ${spec} version --registry ${READ_REGISTRY}`, {
    shell: true, encoding: 'utf8',
  })
  if (r.status === 0) return { exists: true, versions: r.stdout.trim() }
  const err = (r.stderr || '') + (r.stdout || '')
  if (/E404|404 Not Found/.test(err)) return { exists: false }
  throw new Error(`registry 查询失败：\n${err}`)
}

// ---------- 1. 门禁 + 构建 ----------
if (!skipCheck) {
  console.log(`\n== [1/4] 门禁：npm run check（根包 typecheck+build+test） ==`)
  run('npm run check', repoRoot, true)
  console.log(`\n== 门禁：npm run check:host（host/dsh build+test） ==`)
  run('npm run check:host', repoRoot, true)
} else {
  console.log(`\n== [1/4] 跳过门禁（--skip-check），要求 dist 已存在 ==`)
}

// dist 存在性兜底
for (const p of PACKAGES) {
  const dist = join(repoRoot, p.dir, 'dist')
  if (!existsSync(dist)) throw new Error(`缺少构建产物 ${dist}；先跑 npm run check 或去掉 --skip-check`)
}

// ---------- 2. 版本冲突预检 ----------
console.log(`\n== [2/4] 版本冲突预检（registry ${READ_REGISTRY}） ==`)
for (const p of PACKAGES) {
  const r = npmView(p.outName, version)
  if (r.exists) throw new Error(`${p.outName}@${version} 已存在于内网 npm（${r.versions}）；请换版本号`)
  console.log(`  ${p.outName}@${version} 未占用，OK`)
}

// ---------- 3. 暂存（复制 + 改写 package.json + pack 核对） ----------
console.log(`\n== [3/4] 暂存双包 ==`)
const staged = []
for (const p of PACKAGES) {
  const src = join(repoRoot, p.dir)
  const stageDir = join(mkdtempSync(join(tmpdir(), 'amh-publish-')), 'pkg')
  for (const f of p.files) {
    cpSync(join(src, f), join(stageDir, f), { recursive: true })
  }
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  pkg.name = p.outName
  pkg.version = version
  pkg.publishConfig = { ...(pkg.publishConfig ?? {}), access: 'public', registry: WRITE_REGISTRY }
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  // scoped 包自引用改写：cordis.patch.yml 的行 name = 模块导入名，
  // 必须跟随包名改写（DSH 按 name import，否则 ModuleNotFoundError）。
  if (p.selfPatch) {
    const ymlPath = join(stageDir, 'cordis.patch.yml')
    const yml = readFileSync(ymlPath, 'utf8')
    // 只改写活跃 YAML 行（6 空格缩进的 "- name:"），头部注释示例不动；
    // 用「换行+缩进」锚定，避免误伤注释里的无 scope 示例。
    // scoped 名以 @ 开头是 YAML 保留字符，纯量必须加单引号。
    const from = `\n      name: ${pkg.name.replace(`${SCOPE}/`, '')}`
    const to = `\n      name: '${p.outName}'`
    const occurrences = yml.split(from).length - 1
    if (occurrences !== 1) throw new Error(`cordis.patch.yml 中活跃行 '${from.trim()}' 出现 ${occurrences} 次（预期 1 次），请人工核对`)
    const rewritten = yml.replace(from, to)
    if (!/^      name: '@?[\w./-]+'$/m.test(rewritten)) throw new Error('cordis.patch.yml 改写后自检失败：name 行格式不符合预期')
    writeFileSync(ymlPath, rewritten)
    console.log(`    cordis.patch.yml: 活跃行 name 改写为 '${p.outName}'（YAML 单引号）`)
  }
  console.log(`  ${p.outName} -> ${stageDir}`)
  // pack 清单核对（不落盘）
  const list = run(`npm pack --dry-run --json`, stageDir)
  const entries = JSON.parse(list)
  const files = entries.flatMap((e) => e.files || []).map((f) => f.path)
  console.log(`    tarball 文件数：${files.length}`)
  const missing = p.files.filter((f) => !files.some((x) => x === f || x.startsWith(f.replace(/\\/g, '/') + '/')))
  if (missing.length) throw new Error(`暂存清单缺少 ${missing.join(', ')}`)
  staged.push({ pkg: p, stageDir })
}

// ---------- 4. 发布 ----------
console.log(`\n== [4/4] 发布 ==`)
for (const { pkg: p, stageDir } of staged) {
  if (stageOnly) {
    console.log(`  [stage-only] ${p.outName}@${version} 暂存于 ${stageDir}（未发布）`)
    continue
  }
  console.log(`  发布 ${p.outName}@${version} ...`)
  run(`npm publish --registry ${WRITE_REGISTRY} --ignore-scripts`, stageDir, true)
  const r = npmView(p.outName, version)
  if (!r.exists) throw new Error(`发布后回验失败：registry 上查不到 ${p.outName}@${version}`)
  console.log(`  ✓ ${p.outName}@${version} 已上线并回验通过`)
}

console.log(`\n完成。发布记录：`)
for (const { pkg: p } of staged) {
  console.log(`  ${p.outName}@${version}`)
}
if (stageOnly) console.log(`（--stage-only：请到上述暂存目录手动 npm publish，或去掉该参数重跑）`)
