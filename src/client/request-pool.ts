export function requestPool(limit: number) {
  let active = 0
  const waiting: (() => void)[] = []
  return async function run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    await new Promise<void>((resolve, reject) => {
      const abort = () => { const index = waiting.indexOf(start); if (index >= 0) waiting.splice(index, 1); reject(new DOMException('Aborted', 'AbortError')) }
      const start = () => { signal.removeEventListener('abort', abort); ++active; resolve() }
      if (active < limit) start()
      else { waiting.push(start); signal.addEventListener('abort', abort, { once: true }) }
    })
    try { if (signal.aborted) throw new DOMException('Aborted', 'AbortError'); return await work() }
    finally { --active; waiting.shift()?.() }
  }
}
