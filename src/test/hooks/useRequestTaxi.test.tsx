import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useRequestTaxi, type RequestTaxiAsk } from '../../hooks/useRequestTaxi'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../lib/taxi', () => ({ taxiWallet: { forOperator: () => ({ request }) } }))
const operator = { url: 'https://ark.test', signerPubkey: 'ab'.repeat(32) } as never
const first = { url: 'https://taxi.test', satoshis: 100, receiverAddress: 'first' }

it('settles only the current address and checks again after disabling and restoring the QR', async () => {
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
