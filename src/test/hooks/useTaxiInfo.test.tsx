import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useTaxiInfo } from '../../hooks/useTaxiInfo'

const observe = vi.hoisted(() =>
  vi.fn<(show: (info?: { operatorKey: string }) => void, opts: unknown) => () => void>(() => vi.fn()),
)
vi.mock('@arkade-taxi/client/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-taxi/client/wallet')>()),
  taxiClient: () => ({ observeInfo: observe }),
}))

it('disposes the previous terms on URL change, explicit refresh and closing', () => {
  const initialProps: { url?: string } = { url: 'https://a.test' }
  const { result, rerender, unmount } = renderHook(({ url }) => useTaxiInfo(url), { initialProps })
  const answer = (index: number, operatorKey?: string) =>
    act(() => observe.mock.calls[index][0](operatorKey ? { operatorKey } : undefined))
  expect(result.current.checking).toBe(true)
  answer(0, 'a')
  expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'a' } })
  rerender({ url: 'https://b.test' })
  expect(observe.mock.results[0].value).toHaveBeenCalledOnce()
  expect(result.current.checking).toBe(true)
  answer(1)
  expect(result.current).toMatchObject({ checking: false, info: undefined })
  act(() => result.current.refresh())
  expect(observe.mock.results[1].value).toHaveBeenCalledOnce()
  expect(result.current.checking).toBe(true)
  expect(observe).toHaveBeenLastCalledWith(expect.any(Function), expect.objectContaining({ fresh: true }))
  answer(2, 'b')
  expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'b' } })
  rerender({ url: undefined })
  expect(observe.mock.results[2].value).toHaveBeenCalledOnce()
  expect(result.current.checking).toBe(false)
  expect(observe).toHaveBeenCalledTimes(3)
  unmount()
})
