import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { useTaxiPaymentGuard } from '../../hooks/useTaxiPaymentGuard'
import {
  getPendingAssetPayment,
  getPendingDirectTaxi,
  UnreadableTaxiPayment,
  type PendingDirectTaxi,
} from '../../lib/directTaxiSend'
import { UnreadableAssetPayment, type PendingAssetPayment } from '../../lib/pendingAssetPayment'

vi.mock('../../lib/directTaxiSend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/directTaxiSend')>()),
  getPendingAssetPayment: vi.fn(async () => undefined),
  getPendingDirectTaxi: vi.fn(async () => undefined),
}))

const wallet = {} as IWallet
const assetPayment = {
  quoteId: 'quote-1',
  arkAddress: 'tark1recipient',
  assetId: 'asset',
  amount: '500',
  payAmountSats: '1000',
} satisfies PendingAssetPayment
const directPayment = { record: { transferId: 'transfer-1' } } as PendingDirectTaxi
const directKey = 'directTaxiPending:regtest:11'
const assetKey = 'pending-asset-payment:regtest:11'

const renderGuard = (paused = false) =>
  renderHook(() => useTaxiPaymentGuard({ wallet, network: 'regtest', serverUrl: 'https://arkade.example', paused }))

beforeEach(() => {
  localStorage.clear()
  vi.mocked(getPendingAssetPayment).mockReset().mockResolvedValue(undefined)
  vi.mocked(getPendingDirectTaxi).mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  vi.useRealTimers()
})

it('blocks sends until both journals have been read', async () => {
  const { result } = renderGuard()
  expect(result.current.state).toBe('checking')
  await act(async () => {})
  expect(result.current.state).toBe('clear')
  expect(result.current.found).toBeUndefined()
  expect(getPendingDirectTaxi).toHaveBeenCalledWith(wallet, 'regtest', 'https://arkade.example')
  expect(getPendingAssetPayment).toHaveBeenCalledWith(wallet, 'regtest')
})

it('hands the journals it found to the screen', async () => {
  vi.mocked(getPendingDirectTaxi).mockResolvedValue(directPayment)
  vi.mocked(getPendingAssetPayment).mockResolvedValue(assetPayment)
  const { result } = renderGuard()
  await act(async () => {})
  expect(result.current.state).toBe('pending')
  expect(result.current.found).toEqual({ payment: directPayment, assetPayment })
})

it('never reads a journal recorded by another wallet', async () => {
  const { result } = renderGuard(true)
  await act(async () => {})
  expect(result.current.state).toBe('checking')
  expect(getPendingDirectTaxi).not.toHaveBeenCalled()
  expect(getPendingAssetPayment).not.toHaveBeenCalled()
})

it('retries a transient failure after 1 s, 2 s and 4 s, then gives up', async () => {
  vi.useFakeTimers()
  vi.mocked(getPendingDirectTaxi).mockRejectedValue(new Error('the worker is gone'))
  const { result } = renderGuard()
  await act(async () => {})
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(1)
  expect(result.current.state).toBe('checking')
  await act(() => vi.advanceTimersByTimeAsync(999))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(1)
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(2)
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(3)
  expect(result.current.state).toBe('checking')
  await act(() => vi.advanceTimersByTimeAsync(4000))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(4)
  expect(result.current.state).toBe('failed')
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(4)
})

it('clears a transient failure when a retry succeeds', async () => {
  vi.useFakeTimers()
  vi.mocked(getPendingDirectTaxi).mockRejectedValue(new Error('the worker is gone'))
  const { result } = renderGuard()
  await act(() => vi.advanceTimersByTimeAsync(7000))
  expect(result.current.state).toBe('failed')
  vi.mocked(getPendingDirectTaxi).mockResolvedValue(undefined)
  await act(async () => result.current.retry())
  expect(result.current.state).toBe('clear')
})

it('ignores a check that a newer one superseded', async () => {
  let finish: (payment?: PendingDirectTaxi) => void = () => {}
  vi.mocked(getPendingDirectTaxi)
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    .mockImplementation(() => new Promise(() => {}))
  const { result } = renderGuard()
  act(() => result.current.retry())
  await act(async () => finish(undefined))
  expect(result.current.state).toBe('checking')
})

it('stops retrying once the screen is gone', async () => {
  vi.useFakeTimers()
  vi.mocked(getPendingDirectTaxi).mockRejectedValue(new Error('the worker is gone'))
  const { unmount } = renderGuard()
  await act(async () => {})
  unmount()
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(1)
})

describe('with the real journal readers', () => {
  const sender = { identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(1) } } as IWallet
  const renderReal = async (wallet: IWallet) => {
    const actual = await vi.importActual<typeof import('../../lib/directTaxiSend')>('../../lib/directTaxiSend')
    vi.mocked(getPendingDirectTaxi).mockImplementation(actual.getPendingDirectTaxi)
    vi.mocked(getPendingAssetPayment).mockImplementation(actual.getPendingAssetPayment)
    return renderHook(() => useTaxiPaymentGuard({ wallet, network: 'regtest', serverUrl: 'https://arkade.example' }))
  }

  it.each(['directTaxiPending', 'pending-asset-payment'])('pins a corrupt %s journal', async (prefix) => {
    const key = `${prefix}:regtest:${'01'.repeat(32)}`
    localStorage.setItem(key, '{')
    const { result } = await renderReal(sender)
    await act(async () => {})
    expect(result.current.state).toBe('unreadable')
    expect(result.current.unreadableKey).toBe(key)
  })

  it('retries a failing identity instead of offering a discard', async () => {
    vi.useFakeTimers()
    const failing = {
      identity: { xOnlyPublicKey: () => Promise.reject(new Error('the worker is gone')) },
    } as unknown as IWallet
    const { result } = await renderReal(failing)
    await act(() => vi.advanceTimersByTimeAsync(7000))
    expect(result.current.state).toBe('failed')
    expect(result.current.unreadableKey).toBeUndefined()
  })
})

it.each([
  ['a Taxi journal', () => new UnreadableTaxiPayment(directKey, undefined), directKey],
  ['an asset journal', () => new UnreadableAssetPayment(assetKey, undefined), assetKey],
])('pins %s it cannot read, without retrying it', async (_journal, refusal, key) => {
  vi.useFakeTimers()
  localStorage.setItem(key, '{')
  vi.mocked(getPendingDirectTaxi).mockRejectedValue(refusal())
  const { result } = renderGuard()
  await act(async () => {})
  expect(result.current.state).toBe('unreadable')
  expect(result.current.unreadableKey).toBe(key)
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(1)
  expect(localStorage.getItem(key)).toBe('{')
})

it('discards an unreadable record to a dated copy, then checks again', async () => {
  vi.setSystemTime(1_700_000_000_000)
  localStorage.setItem(directKey, '{"half":')
  vi.mocked(getPendingDirectTaxi).mockRejectedValueOnce(new UnreadableTaxiPayment(directKey, undefined))
  const { result } = renderGuard()
  await act(async () => {})
  expect(result.current.state).toBe('unreadable')
  await act(async () => result.current.discard())
  expect(localStorage.getItem(directKey)).toBeNull()
  expect(localStorage.getItem(`${directKey}:discarded:1700000000`)).toBe('{"half":')
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(2)
  expect(result.current.state).toBe('clear')
})

it('discards nothing once the record under the key has changed', async () => {
  localStorage.setItem(directKey, '{"half":')
  vi.mocked(getPendingDirectTaxi).mockRejectedValueOnce(new UnreadableTaxiPayment(directKey, undefined))
  const { result } = renderGuard()
  await act(async () => {})
  expect(result.current.state).toBe('unreadable')
  localStorage.setItem(directKey, '{"transferId":"another-tab"}')
  await act(async () => result.current.discard())
  expect(localStorage.getItem(directKey)).toBe('{"transferId":"another-tab"}')
  expect(Object.keys(localStorage).filter((stored) => stored.includes(':discarded:'))).toHaveLength(0)
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(2)
})

it.each(['dropped', 'refused'] as const)('keeps an unreadable record when its copy is %s', async (outcome) => {
  localStorage.setItem(directKey, '{"half":')
  vi.mocked(getPendingDirectTaxi).mockRejectedValue(new UnreadableTaxiPayment(directKey, undefined))
  const { result } = renderGuard()
  await act(async () => {})
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    if (outcome === 'refused') throw new Error('QuotaExceededError')
  })
  await act(async () => result.current.discard())
  write.mockRestore()
  expect(localStorage.getItem(directKey)).toBe('{"half":')
  expect(result.current.state).toBe('unreadable')
  expect(getPendingDirectTaxi).toHaveBeenCalledTimes(1)
})
