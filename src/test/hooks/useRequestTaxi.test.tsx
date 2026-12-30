import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useRequestTaxi, type RequestTaxiAsk } from '../../hooks/useRequestTaxi'
import { emptyOperatorInfo } from '../../lib/operator'
import { taxiWallet } from '../../lib/taxi'

const operator = {
  ...emptyOperatorInfo,
  url: 'https://ark.test',
  signerPubkey: 'ab'.repeat(32),
  network: 'regtest',
  dust: 330n,
}
const first = { url: 'https://taxi.test', satoshis: 100, receiverAddress: 'first' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('releases the QR without Taxi after 1.5 seconds when the service never answers', async () => {
  vi.useFakeTimers()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}))
  const { result } = renderHook(() => useRequestTaxi(first, operator))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1499)
  })
  expect(fetch).toHaveBeenCalledOnce()
  expect(result.current).toEqual({ checking: true })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(result.current).toEqual({ checking: false })
})

it('settles only the current address and checks again after disabling and restoring the QR', async () => {
  const request = vi.fn()
  vi.spyOn(taxiWallet, 'forOperator').mockReturnValue({ ...taxiWallet.forOperator(operator), request })
  let answer!: (value: unknown) => void
  const taxi = { payer: 'receiver', url: first.url, operatorKey: 'cd'.repeat(32) }
  request.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValue(taxi)
  const initialProps: { ask?: RequestTaxiAsk } = { ask: first }
  const { result, rerender } = renderHook(({ ask }) => useRequestTaxi(ask, operator), { initialProps })
  expect(result.current).toEqual({ checking: true })
  const ask = { ...first, receiverAddress: 'second' }
  rerender({ ask })
  await waitFor(() => expect(result.current).toEqual({ checking: false, taxi }))
  await act(async () => answer(undefined))
  expect(result.current).toEqual({ checking: false, taxi })
  rerender({})
  expect(result.current).toEqual({ checking: false })
  expect(request).toHaveBeenCalledTimes(2)
  rerender({ ask })
  expect(result.current).toEqual({ checking: true })
  await waitFor(() => expect(result.current).toEqual({ checking: false, taxi }))
})
