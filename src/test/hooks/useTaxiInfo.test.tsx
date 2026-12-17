import { renderHook, waitFor } from '@testing-library/react'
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
  expect(result.current).toEqual({ checking: true })
  await waitFor(() => expect(result.current).toEqual({ checking: false, info: { operatorKey: 'ab' } }))
  expect(info).toHaveBeenCalledWith({ maxAgeMs: 30_000 })

  info.mockReturnValue(new Promise(() => {}))
  rerender({ url: 'https://b.test' })
  expect(result.current).toEqual({ checking: true })
})

it('answers without info when the Taxi cannot be read, and checks nothing without a URL', async () => {
  info.mockRejectedValue(new Error('down'))
  const { result } = renderHook(() => useTaxiInfo('https://a.test'))
  await waitFor(() => expect(result.current).toEqual({ checking: false, info: undefined }))
  expect(renderHook(() => useTaxiInfo(undefined)).result.current).toEqual({ checking: false })
})
