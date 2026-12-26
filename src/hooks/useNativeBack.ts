import { useEffect, useRef } from 'react'
import { registerNativeBack } from '../lib/nativeBack'
import { isNativeHost } from '../lib/nativeBridge'

/** Re-rendering a dialog must not move it above a more recently opened dialog. */
export function useNativeBack(open: boolean | undefined, close: () => void) {
  const latest = useRef(close)
  latest.current = close

  useEffect(() => {
    if (!open || !isNativeHost()) return
    return registerNativeBack(() => latest.current())
  }, [open])
}
