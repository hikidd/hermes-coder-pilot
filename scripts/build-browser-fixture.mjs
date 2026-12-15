import { build } from 'esbuild'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const path = name => fileURLToPath(new URL(name, root))
const out = path('.test-runtime/browser-assets/')
await mkdir(out, { recursive: true })
await mkdir(path('.test-runtime/screenshots/'), { recursive: true })
await build({ entryPoints: [path('tests/fixtures/browser-host.jsx')], outfile: `${out}/host.js`,
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"development"' },
})
await writeFile(`${out}/sdk.js`, 'import {SDK} from "./host.js"; export const {host,ROUTES_AREA,SIDEBAR_NAV_AREA,useValue,useTheme}=SDK;\n')
const baseline = process.env.DSH_CODER_BASELINE || fileURLToPath(new URL('../dsh-coder/', root))
try {
  await access(`${baseline}/src/client/CoderPanel.tsx`)
  const importPath = name => JSON.stringify(`${baseline}/src/client/${name}`)
  await build({ stdin: { contents: `
    import {CoderPanel} from ${importPath('CoderPanel.tsx')};
    import styles from ${importPath('styles.css')};
    import workbench from ${importPath('workbench.css')};
    import board from ${importPath('session-board.css')};
    import xterm from '@xterm/xterm/css/xterm.css';
    const style=document.createElement('style');
    style.textContent=styles+workbench+board+'\\n@scope (.dc-root) {\\n'+xterm+'\\n}';
    document.head.append(style); export default CoderPanel;
  `, resolveDir: fileURLToPath(root), loader: 'tsx' }, outfile: `${out}/baseline.js`,
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'], loader: { '.css': 'text' },
  })
  console.log('已构建当前 dsh-coder 源码的只读 UI 对比入口。')
} catch (error) {
  if (error.code !== 'ENOENT') throw error
  console.log('未找到 dsh-coder 对比源码；仅构建 CoderPilot 浏览器夹具。')
}
console.log('已构建浏览器适配夹具；该夹具不是完整 Hermes 宿主。')
