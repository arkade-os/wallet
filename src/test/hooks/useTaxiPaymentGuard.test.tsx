import { act, renderHook } from '@testing-library/react'
import type { IWallet } from '@arkade-os/sdk'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useTaxiPaymentGuard } from '../../hooks/useTaxiPaymentGuard'
import { taxiWallet } from '../../lib/taxi'

const { storeAssetPayment } = taxiWallet.journal
const sender = '01'.repeat(32)
const identity = vi.fn(async () => new Uint8Array(32).fill(1))
const wallet = { identity: { xOnlyPublicKey: identity } } as unknown as IWallet
const renderGuard = (paused = false) =>
  renderHook(() => useTaxiPaymentGuard({ wallet, network: 'regtest', serverUrl: 'https://arkade.example', paused }))
const directKey = 'directTaxiPending:regtest:' + sender
const assetPayment = {
  quoteId: 'quote-1',
  arkAddress: 'tark1recipient',
  assetId: 'asset',
  amount: '500',
  payAmountSats: '1000',
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('wallet', JSON.stringify({ pubkey: sender }))
  identity.mockReset()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.removeItem('wallet')
})

it('keeps sending blocked when another tab has removed the wallet before the journal check', async () => {
  localStorage.removeItem('wallet')
  const { result } = renderGuard()
  await act(() => vi.advanceTimersByTimeAsync(7_000))
  expect(result.current.state).toBe('failed')
  expect(result.current.unreadableKey).toBeUndefined()
})

it('blocks sends during startup and finds the active wallet’s actual asset journal', async () => {
  storeAssetPayment(sender, 'regtest', assetPayment)
  const { result } = renderGuard()
  expect(result.current.state).toBe('checking')
  await act(async () => {})
  expect(result.current).toMatchObject({ state: 'pending', found: { assetPayment } })
})

it('avoids reading another wallet while paused', async () => {
  const { result } = renderGuard(true)
  await act(async () => {})
  expect(result.current.state).toBe('checking')
  expect(identity).not.toHaveBeenCalled()
})

it('offers a retry instead of discard after transient identity failures', async () => {
  identity.mockRejectedValue(new Error('worker gone'))
  const { result } = renderGuard()
  await act(() => vi.advanceTimersByTimeAsync(6999))
  expect(result.current.state).toBe('checking')
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(result.current.state).toBe('failed')
  expect(result.current.unreadableKey).toBeUndefined()
  identity.mockReset()
  await act(async () => result.current.retry())
  expect(result.current.state).toBe('clear')
})

it('ignores a stale identity result while a newer check is running', async () => {
  let finish!: (key: Uint8Array<ArrayBuffer>) => void
  identity
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    .mockImplementation(() => new Promise(() => {}))
  const { result } = renderGuard()
  act(() => result.current.retry())
  await act(async () => finish(new Uint8Array(32).fill(1)))
  expect(result.current.state).toBe('checking')
})

it('stops retrying on unmount', async () => {
  identity.mockRejectedValue(new Error('worker gone'))
  const { unmount } = renderGuard()
  await act(async () => {})
  unmount()
  identity.mockClear()
  await act(() => vi.advanceTimersByTimeAsync(60000))
  expect(identity).not.toHaveBeenCalled()
})

it.each([directKey, 'pending-asset-payment:regtest:' + sender])('backs up corrupt %s and checks again', async (key) => {
  vi.setSystemTime(1_700_000_000_000)
  localStorage.setItem(key, '{')
  const { result } = renderGuard()
  await act(() => vi.advanceTimersByTimeAsync(60000))
  expect(result.current).toMatchObject({ state: 'unreadable', unreadableKey: key })
  await act(async () => result.current.discard())
  expect(localStorage.getItem(key)).toBeNull()
  expect(localStorage.getItem(key + ':discarded:1700000060')).toBe('{')
  expect(result.current.state).toBe('clear')
})

it.each(['dropped', 'refused'])('keeps the original if browser storage %s its backup', async (outcome) => {
  localStorage.setItem(directKey, '{')
  const { result } = renderGuard()
  await act(async () => {})
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    if (outcome === 'refused') throw new Error('QuotaExceededError')
  })
  await act(async () => result.current.discard())
  write.mockRestore()
  expect(localStorage.getItem(directKey)).toBe('{')
  expect(result.current.state).toBe('unreadable')
})
