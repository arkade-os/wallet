import { useEffect, useState, type RefObject } from 'react'

const SAMPLE_MS = 100
const STEADY_SAMPLES = 5

/**
 * True once the element stood still for 500 ms, with the same `content` and with the focus in this window.
 * Until then a tap may have been meant for what was there before. Without `content` it is never true.
 */
export function useSteady(element: RefObject<HTMLElement>, content?: string): boolean {
  const [steady, setSteady] = useState<string>()

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined

    const place = () => JSON.stringify(element.current?.getBoundingClientRect())
    const stop = () => {
      clearInterval(timer)
      setSteady(undefined)
    }
    const start = () => {
      stop()
      if (content === undefined) return
      let last = place()
      let samples = 0
      timer = setInterval(() => {
        const now = place()
        samples = now && now === last ? samples + 1 : 0
        last = now
        if (!samples) setSteady(undefined)
        else if (samples >= STEADY_SAMPLES) setSteady(content)
      }, SAMPLE_MS)
    }
    const restart = () => (document.hidden ? stop() : start())

    start()
    window.addEventListener('blur', stop)
    window.addEventListener('focus', start)
    document.addEventListener('visibilitychange', restart)
    return () => {
      clearInterval(timer)
      window.removeEventListener('blur', stop)
      window.removeEventListener('focus', start)
      document.removeEventListener('visibilitychange', restart)
    }
  }, [element, content])

  return content !== undefined && steady === content
}
