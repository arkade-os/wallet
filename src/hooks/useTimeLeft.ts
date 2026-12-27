import { useEffect, useReducer } from 'react'

/** Milliseconds until `end`, renewed every second and at the end itself. Never negative. */
export function useTimeLeft(end: number): number {
  const [, tick] = useReducer((count: number) => count + 1, 0)
  const left = Math.max(0, end - Date.now())

  useEffect(() => {
    if (!left) return
    const timer = setTimeout(tick, left % 1000 || 1000)
    return () => clearTimeout(timer)
  })

  return left
}

export const prettyTimeLeft = (left: number): string => {
  const seconds = Math.ceil(left / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
