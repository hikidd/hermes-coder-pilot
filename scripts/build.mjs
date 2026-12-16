import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const path = value => fileURLToPath(new URL(value, root))
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 9)) throw new Error('构建要求 Node >=24.9.0。')
await mkdir(new URL('lib/', root), { recursive: true })
await mkdir(new URL('desktop/', root), { recursive: true })

await build({
  entryPoints: [path('src/host/server.ts')], outfile: path('lib/host.mjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm',
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  define: { __CODER_TERMINALS__: 'true' },
})

const result = await build({
  entryPoints: [path('src/client/index.tsx')], outfile: path('desktop/plugin.js'),
  bundle: true, platform: 'browser', target: 'es2022', format: 'esm',
  minify: true, metafile: true,
  external: ['react', 'react/jsx-runtime', '@hermes/plugin-sdk'],
  loader: { '.css': 'text' },
  define: { __HERMES_CODER_VERSION__: JSON.stringify(manifest.version) },
})
if (Object.keys(result.metafile.inputs).some(file => /node_modules[\\/]react[\\/]/.test(file))) {
  throw new Error('插件不能打包第二份 React。')
}
const imports = result.metafile.outputs[path('desktop/plugin.js')]?.imports ?? Object.values(result.metafile.outputs).flatMap(output => output.imports)
const allowed = new Set(['react', 'react/jsx-runtime', '@hermes/plugin-sdk'])
for (const item of imports) if (item.external && !allowed.has(item.path)) throw new Error(`不受支持的宿主导入：${item.path}`)
const entry = await readFile(new URL('desktop/plugin.js', root))
if (entry.byteLength > 16 * 1024 * 1024) throw new Error('插件入口超过宿主 16 MiB 限制。')
if (entry.includes('__DSH_TRANSPORT__') || entry.includes('@deepseek-ai/')) throw new Error('前端产物仍包含 DSH 接入。')

const definitions = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
  'import { TOOL_DEFINITIONS } from "./src/host/tools.ts"; process.stdout.write(JSON.stringify(TOOL_DEFINITIONS));',
], { cwd: fileURLToPath(root), encoding: 'utf8' })
if (definitions.status !== 0) throw new Error(`工具定义生成失败：${definitions.stderr}`)
const tools = JSON.parse(definitions.stdout)
const expectedTools = ['coder_list_workspaces', 'coder_list_sessions', 'coder_start_session', 'coder_read_output', 'coder_read_transcript', 'coder_send_task', 'coder_interrupt', 'coder_send_keys', 'coder_stop_session', 'coder_upload_file', 'coder_download_file']
if (!Array.isArray(tools) || tools.length !== expectedTools.length || new Set(tools.map(tool => tool.name)).size !== expectedTools.length || expectedTools.some(name => !tools.some(tool => tool.name === name))) throw new Error('安装包必须包含完整的 11 个工具定义。')
await writeFile(new URL('lib/tool-definitions.json', root), JSON.stringify(tools, null, 2) + '\n')
await writeFile(new URL('lib/build-info.json', root), JSON.stringify({
  name: manifest.name, version: manifest.version, node: manifest.engines.node,
  fileService: 'https://dump.kidd.one',
  dshBaseline: 'e9c3422e89865ead16d794ba44304b3c7dfe0a90',
  hermesReference: '8c0fe7fe9af01ffbbdc718bc8e30e76e9a6e7316',
}, null, 2) + '\n')
console.log(`已构建 ${manifest.name} ${manifest.version}：Node 核心、共享 React 页面和 11 个工具定义。`)
