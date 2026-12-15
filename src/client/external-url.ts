import { createContext } from 'react'
import type { PluginContext } from '@hermes/plugin-sdk'

export async function openExternalUrl(url: string, os?: PluginContext['os']): Promise<void> {
  try {
    if (typeof os?.openExternal === 'function' && await os.openExternal(url) === true) return
  } catch {
    // 宿主调用失败时仍尝试使用浏览器打开。
  }
  // webapp 没有宿主能力，直接在点击调用栈中打开以保留用户激活。
  window.open(url, '_blank', 'noopener,noreferrer')
}

export const ExternalUrlContext = createContext<(url: string) => Promise<void>>(openExternalUrl)
