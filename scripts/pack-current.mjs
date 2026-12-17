import { spawnSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
if (manifest.name !== lock.name || manifest.version !== lock.version || manifest.name !== lock.packages[''].name || manifest.version !== lock.packages[''].version) throw new Error('包清单与锁文件不一致。')
const built = spawnSync(process.execPath, [join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' })
if (built.status !== 0) throw new Error('构建失败，未生成安装包。')
const staging = await mkdtemp(join(tmpdir(), 'coder-pilot-package-'))
const packageRoot = join(staging, 'coder-pilot')
const files = ['plugin.yaml', '__init__.py', 'hermes_bridge.py', 'hermes_identity.py', 'hermes_cron.py',
  'dashboard/manifest.json', 'dashboard/plugin_api.py', 'dashboard/no-ui.js',
  'desktop/plugin.js', 'lib/host.mjs', 'lib/tool-definitions.json', 'lib/build-info.json',
  'README.md', 'VALIDATION.md', 'DESKTOP-TROUBLESHOOTING.md', 'scripts/diagnose-desktop.py', 'LICENSE', 'THIRD_PARTY_NOTICES.md']
try {
  await mkdir(packageRoot)
  for (const file of files) {
    let current = root
    for (const component of file.split('/')) {
      current = join(current, component)
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`发行文件路径不能包含符号链接：${file}`)
    }
    if (!(await lstat(current)).isFile()) throw new Error(`发行内容必须为普通文件：${file}`)
    await mkdir(dirname(join(packageRoot, file)), { recursive: true })
    await cp(join(root, file), join(packageRoot, file), { recursive: false })
  }
  const { name, version, description, type, license, repository, engines } = manifest
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name, version, description, type, license, repository, engines }, null, 2) + '\n')
  const artifacts = join(root, 'artifacts'); await mkdir(artifacts, { recursive: true })
  const filename = `${manifest.name}-${manifest.version}.tar.gz`
  const destination = join(artifacts, filename)
  const packed = spawnSync('tar', ['-czf', destination, '-C', staging, 'coder-pilot'], { cwd: root, stdio: 'inherit' })
  if (packed.status !== 0) throw new Error('安装包生成失败。')
  const digest = createHash('sha256').update(await readFile(destination)).digest('hex')
  await writeFile(`${destination}.sha256`, `${digest}  ${filename}\n`)
  console.log(`已生成 ${destination}`)
  console.log(`SHA256 ${digest}`)
} finally {
  await rm(staging, { recursive: true, force: true })
}
