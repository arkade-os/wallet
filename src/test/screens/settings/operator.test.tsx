import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as operator from '../../../lib/operator'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import Operator from '../../../screens/Settings/Operator'
import { mockOperatorContextValue, mockWalletContextValue } from '../mocks'

const sender = '11'.repeat(32)
const direct = 'directTaxiPending:regtest:' + sender
const asset = 'pending-asset-payment:regtest:' + sender
const payment = JSON.stringify({
  quoteId: 'old',
  arkAddress: 'recipient',
  assetId: '55'.repeat(34),
  amount: '101',
  payAmountSats: '765',
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const setup = async (beforeLock?: () => Promise<void>) => {
  const request = vi.fn(async (_: string, run: () => Promise<void>) => {
    await beforeLock?.()
    return run()
  })
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: { request } } }))
  const svcWallet = { identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(17) } }
  const resetWallet = vi.fn().mockRejectedValue(new Error('stop before reload'))
  const url = 'https://other.test'
  vi.spyOn(operator, 'getOperatorInfo').mockResolvedValue({ ...operator.emptyOperatorInfo, network: 'signet', url })
  const { unmount } = render(
    <OperatorContext.Provider value={mockOperatorContextValue}>
      <WalletContext.Provider value={{ ...mockWalletContextValue, resetWallet, svcWallet } as any}>
        <Operator />
      </WalletContext.Provider>
    </OperatorContext.Provider>,
  )
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: url } })
  await screen.findByText('Operator found')
  return { input, button: screen.getByRole('button', { name: 'Connect to operator' }), resetWallet, request, unmount }
}

it.each([
  [direct, '{'],
  [asset, '{'],
  [asset, payment],
])('keeps the original payment at %s on Enter', async (key, value) => {
  localStorage.setItem(key, value)
  const { input, resetWallet, button } = await setup()
  await act(async () => fireEvent.keyUp(input, { key: 'Enter' }))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Send/)
  expect(localStorage.getItem(key)).toBe(value)
  localStorage.removeItem(key)
  await act(async () => fireEvent.click(button))
  expect(resetWallet).toHaveBeenCalledTimes(1)
})

it('checks again when the current wallet lock opens, even if the new operator is on another network', async () => {
  const { request, button, resetWallet } = await setup(async () => localStorage.setItem(asset, payment))
  await act(async () => fireEvent.click(button))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith(direct, expect.any(Function))
  expect(screen.getByTestId('error-message')).toHaveTextContent(/unfinished payment/)
})

it('still checks stored payments when the browser cannot start new Taxi sends', async () => {
  const { button, resetWallet } = await setup()
  vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: undefined } }))
  localStorage.setItem(asset, payment)
  await act(async () => fireEvent.click(button))
  expect(resetWallet).not.toHaveBeenCalled()
  localStorage.removeItem(asset)
  await act(async () => fireEvent.click(button))
  expect(resetWallet).toHaveBeenCalledOnce()
})

it('keeps the wallet when lock acquisition fails', async () => {
  const { button, resetWallet } = await setup(async () => {
    throw new Error('lock denied')
  })
  await act(async () => fireEvent.click(button))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Couldn't check/)
})

it('drops a queued change when the user leaves', async () => {
  const wait = Promise.withResolvers<void>()
  const { button, input, resetWallet, request, unmount } = await setup(() => wait.promise)
  fireEvent.click(button)
  fireEvent.keyUp(input, { key: 'Enter' })
  unmount()
  wait.resolve()
  await Promise.all(request.mock.results.map(({ value }) => value))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledOnce()
})
