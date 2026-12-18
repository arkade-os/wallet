import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { useTaxiInfo } from '../../hooks/useTaxiInfo'

const info = vi.hoisted(() => vi.fn())
vi.mock('../../lib/receiverTaxi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/receiverTaxi')>()),
  taxiClient: () => ({ info }),
}))

beforeEach(() => {
  info.mockReset()
})

it('reads the Taxi once per URL, checking until it answers', async () => {
  info.mockResolvedValue({ operatorKey: 'ab' })
  const { result, rerender } = renderHook(({ url }) => useTaxiInfo(url), { initialProps: { url: 'https://a.test' } })
  expect(result.current).toMatchObject({ checking: true })
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'ab' } }))
  expect(info).toHaveBeenCalledWith({ maxAgeMs: 30_000 })

  info.mockReturnValue(new Promise(() => {}))
  rerender({ url: 'https://b.test' })
  expect(result.current).toMatchObject({ checking: true })
})

it('answers without info when the Taxi cannot be read, and checks nothing without a URL', async () => {
  info.mockRejectedValue(new Error('down'))
  const { result } = renderHook(() => useTaxiInfo('https://a.test'))
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, info: undefined }))
  expect(renderHook(() => useTaxiInfo(undefined)).result.current).toMatchObject({ checking: false })
})

it('reads the Taxi afresh on refresh, checking until it answers', async () => {
  info.mockResolvedValue({ operatorKey: 'ab' })
  const { result } = renderHook(() => useTaxiInfo('https://a.test'))
  await waitFor(() => expect(result.current.checking).toBe(false))
  info.mockResolvedValue({ operatorKey: 'cd' })
  act(() => result.current.refresh())
  expect(result.current.checking).toBe(true)
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'cd' } }))
  expect(info).toHaveBeenLastCalledWith({ maxAgeMs: 0 })
})

it('keeps the newer Taxi’s terms when an older read answers late', async () => {
  let answerA: (value: unknown) => void = () => {}
  info.mockReturnValueOnce(new Promise((resolve) => (answerA = resolve))).mockResolvedValueOnce({ operatorKey: 'b' })
  const { result, rerender } = renderHook(({ url }) => useTaxiInfo(url), { initialProps: { url: 'https://a.test' } })
  rerender({ url: 'https://b.test' })
  await waitFor(() => expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'b' } }))
  await act(async () => answerA({ operatorKey: 'a' }))
  expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'b' } })
})

it('reads the terms again behind the cached ones it shows, without checking', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    let answer: (value: unknown) => void = () => {}
    info.mockResolvedValueOnce({ operatorKey: 'ab' }).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useTaxiInfo('https://a.test'))
    await waitFor(() => expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'ab' } }))
    expect(info).toHaveBeenLastCalledWith({ maxAgeMs: 1 })

    await act(async () => answer({ operatorKey: 'cd' }))
    expect(result.current).toMatchObject({ checking: false, info: { operatorKey: 'cd' } })
  } finally {
    vi.useRealTimers()
  }
})
