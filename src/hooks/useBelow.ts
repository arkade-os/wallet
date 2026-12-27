import { useEffect, type RefObject } from 'react'

/** Reports how many children of the element still end below the visible part of the sheet. */
export function useBelow(parent: RefObject<HTMLElement>, onBelow: (count: number) => void) {
  useEffect(() => {
    const area = parent.current?.closest('[data-sheet-body]')
    if (!area) return
    const measure = () => {
      const edge = area.getBoundingClientRect().bottom + 1
      const children = Array.from(parent.current?.children ?? [])
      onBelow(children.filter((child) => child.getBoundingClientRect().bottom > edge).length)
    }
    measure()
    area.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      area.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [])
}
