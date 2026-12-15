import { useContext, useState, type FormEvent } from 'react'
import type { AuthState } from '../shared/contracts.ts'
import { api, errorMessage } from './api.ts'
import { ExternalUrlContext } from './external-url.ts'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'

declare const __HERMES_CODER_VERSION__: string

export function LoginForm({ onLogin, restoreError }: { onLogin: (state: AuthState) => void; restoreError?: string }) {
  const openExternal = useContext(ExternalUrlContext)
  const [url, setUrl] = useState(''); const [token, setToken] = useState(''); const [remember, setRemember] = useState(false)
  const [error, setError] = useState(restoreError ?? ''); const [busy, setBusy] = useState(false)
  let authUrl = ''; let insecure = false
  try { const value = new URL(url); if (['http:', 'https:'].includes(value.protocol) && !value.username && !value.password && !value.search && !value.hash) { authUrl = `${value.href.replace(/\/+$/, '')}/cli-auth`; insecure = value.protocol === 'http:' } } catch {}
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return
    const submitted = token; setToken(''); setError(''); setBusy(true)
    try { onLogin(await api.login(url, submitted, remember)) } catch (error) { setError(errorMessage(error)) } finally { setBusy(false) }
  }
  return <div className="dc-login"><div className="dc-eyebrow">CODER / CONNECTION</div><div className="dc-login-icon"><Icon name="terminal"/></div><h1>连接 Coder</h1><p className="dc-muted">在 Hermes 中查看工作区，接入已有的 cc 终端。</p>
    <form onSubmit={submit} className="dc-card dc-login-form">
      <label>Coder 服务地址<input type="url" placeholder="https://coder.example.com" value={url} onChange={event => setUrl(event.target.value)} required autoComplete="url" disabled={busy}/></label>
      <div className="dc-auth-step"><span className="dc-step">1</span><div><strong>在 Coder 网页获取 Token</strong><p>在你的部署登录后，复制 CLI 访问令牌。</p></div><button type="button" className="dc-button" aria-disabled={!authUrl} onClick={() => { if (!authUrl) { setError('请先填写有效的服务地址。'); return } void openExternal(authUrl) }}>打开登录页 ↗</button></div>
      {insecure && <p role="alert" className="dc-warning">HTTP 不加密。Token 和终端内容可能被网络中的其他人读取，建议使用 HTTPS。</p>}
      <label><span><span className="dc-step">2</span> 粘贴访问 Token</span><input type="password" value={token} onChange={event => setToken(event.target.value)} required autoComplete="off" spellCheck={false} placeholder="Token 仅通过 Hermes 后端使用" disabled={busy}/></label>
      <label className="dc-checkbox"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} disabled={busy}/>记住登录</label>
      <p className="dc-small dc-muted">默认只保存在后端内存。勾选后保存到 Hermes 插件私有文件，并非系统加密保险库。</p>
      {error && <div className="dc-error" role="alert">{error}</div>}
      <button className="dc-primary" disabled={busy} type="submit">{busy ? '正在验证…' : '连接工作区'} <span>→</span></button>
      <p className="dc-small dc-muted">插件版本 v{__HERMES_CODER_VERSION__}</p>
    </form><p className="dc-small dc-muted">不需要先运行 coder login · 不会把 Token 发送给模型</p></div>
}
