import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../../../App'
import { ToastProvider } from '../../../components/Toast'
import * as operator from '../../../lib/operator'
import { taxiWallet } from '../../../lib/taxi'
import { SettingsOptions } from '../../../lib/types'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { readConfigFromStorage } from '../../../lib/storage'
import { BackupContext } from '../../../providers/backup'
import { ConfigProvider } from '../../../providers/config'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import {
  mockBackupContextValue,
  mockNavigationContextValue,
  mockOperatorContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
} from '../mocks'

vi.mock('../../../lib/jsCapabilities', () => ({ detectJSCapabilities: async () => ({ isSupported: true }) }))
vi.mock('../../../hooks/useReducedMotion', () => ({ useReducedMotion: () => true }))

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
  Reflect.deleteProperty(navigator, 'locks')
})

const setup = async (beforeLock?: () => Promise<void>) => {
  const request = vi.fn(async (_: string, run: () => Promise<void>) => {
    await beforeLock?.()
    return run()
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
  const svcWallet = { identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(17) } }
  const resetWallet = vi.fn().mockRejectedValue(new Error('stop before reload'))
  const backupConfig = vi.fn().mockRejectedValue(new Error('backup failed'))
  const url = 'https://other.test'
  vi.spyOn(operator, 'getOperatorInfo').mockResolvedValue({ ...operator.emptyOperatorInfo, network: 'signet', url })
  const wallet = { ...mockWalletContextValue.wallet, pubkey: 'stored-pubkey', network: 'regtest' }
  const context = { ...mockWalletContextValue, wallet, resetWallet, svcWallet, walletLoaded: true, initialized: true }
  const app = (dataReady: boolean) => (
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, screen: Pages.Settings }}>
      <OptionsContext.Provider value={{ ...mockOptionsContextValue, option: SettingsOptions.Operator }}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <WalletContext.Provider value={{ ...context, dataReady } as any}>
            <ConfigProvider>
              <BackupContext.Provider value={{ ...mockBackupContextValue, backupConfig }}>
                <ToastProvider>
                  <App />
                </ToastProvider>
              </BackupContext.Provider>
            </ConfigProvider>
          </WalletContext.Provider>
        </OperatorContext.Provider>
      </OptionsContext.Provider>
    </NavigationContext.Provider>
  )
  const { unmount, rerender } = render(app(true))
  const completeReset = () => resetWallet.mockImplementationOnce(async () => rerender(app(false)))
  const input = await screen.findByRole('textbox')
  fireEvent.change(input, { target: { value: url } })
  await screen.findByText('Operator found')
  const button = screen.getByRole('button', { name: 'Connect to operator' })
  return { input, button, resetWallet, completeReset, backupConfig, request, unmount }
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

it.each(['{', '{}', '[null]', 'unavailable'])(
  'preserves unreadable Taxi activity (%s) with empty payment journals',
  async (value) => {
    const { button, resetWallet, backupConfig } = await setup()
    const stored = value === 'unavailable' ? '[]' : value
    localStorage.setItem('taxiActivity', stored)
    const read = Storage.prototype.getItem
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (key === 'taxiActivity' && value === 'unavailable') throw new Error('storage unavailable')
      return read.call(this, key)
    })
    await act(async () => fireEvent.click(button))
    get.mockRestore()
    expect(resetWallet).not.toHaveBeenCalled()
    expect(backupConfig).not.toHaveBeenCalled()
    expect(readConfigFromStorage()?.operatorUrl).not.toBe('https://other.test')
    expect(localStorage.getItem('taxiActivity')).toBe(stored)
    expect(screen.getByTestId('error-message')).toHaveTextContent(/Activity/)
    localStorage.setItem('taxiActivity', '[]')
    await act(async () => fireEvent.click(button))
    expect(resetWallet).toHaveBeenCalledOnce()
  },
)

const refund = {
  role: 'sender',
  network: 'regtest',
  taxiUrl: 'https://taxi.test',
  transferId: 'old-payment',
  mode: 'recycle',
  state: 'refunded',
  lockupTxid: '22'.repeat(32),
  expectedReleaseTxid: '33'.repeat(32),
  units: '5000',
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_001,
} as const

it('blocks an operator switch after 200 newer payments when a refund is only reported', async () => {
  const { button, resetWallet } = await setup()
  const reported = { ...refund, expectedReleaseTxid: undefined, releaseTxid: '44'.repeat(32) }
  localStorage.setItem('taxiActivity', JSON.stringify([reported]))
  for (let i = 0; i < 200; i++) {
    taxiWallet.activity.record({
      ...refund,
      expectedReleaseTxid: undefined,
      transferId: 'done_' + i,
      state: 'recycled',
    })
  }
  await act(async () => fireEvent.click(button))
  const retained = taxiWallet.activity.read('regtest').find((row) => row.transferId === refund.transferId)
  expect(retained?.state).toBe('refunded')
  expect(retained?.releaseTxid).toBeUndefined()
  expect(resetWallet).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Activity/)
})

it('protects a signed return recorded under the lock until the wallet sees the payout', async () => {
  const { button, resetWallet } = await setup(async () => taxiWallet.activity.record(refund))
  await act(async () => fireEvent.click(button))
  expect(taxiWallet.activity.read('regtest')).toMatchObject([refund])
  expect(resetWallet).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Activity/)
  taxiWallet.activity.confirmSenderReleases('regtest', [{ txid: refund.expectedReleaseTxid, vout: 1 }])
  await act(async () => fireEvent.click(button))
  expect(resetWallet).toHaveBeenCalledOnce()
})

it('still checks stored payments when the browser cannot start new Taxi sends', async () => {
  const { button, resetWallet } = await setup()
  Reflect.deleteProperty(navigator, 'locks')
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

it.each([
  ['taxiActivity', '{', /Activity/],
  [direct, '{', /Send/],
  [asset, payment, /unfinished payment/],
] as const)('checks %s again at the end of reset preparation', async (key, value, warning) => {
  const { button, resetWallet, backupConfig } = await setup()
  resetWallet.mockImplementationOnce(async (check) => {
    localStorage.setItem(key, value)
    check?.()
  })
  await act(async () => fireEvent.click(button))
  expect(resetWallet).toHaveBeenCalledOnce()
  expect(backupConfig).not.toHaveBeenCalled()
  expect(localStorage.getItem(key)).toBe(value)
  expect(screen.getByTestId('error-message')).toHaveTextContent(warning)
})

it('shows a reset failure even if the user edits the address during reset', async () => {
  const { button, input, resetWallet } = await setup()
  const reset = Promise.withResolvers<void>()
  resetWallet.mockReturnValueOnce(reset.promise)
  await act(async () => fireEvent.click(button))
  expect(resetWallet).toHaveBeenCalledOnce()
  await act(async () => fireEvent.change(input, { target: { value: 'https://edited.test' } }))
  await act(async () => reset.reject(new Error('reset failed')))
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Could not reset the wallet/)
})

it('reports a local save failure before attempting a backup', async () => {
  const { button, completeReset, backupConfig } = await setup()
  completeReset()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('storage full')
  })
  await act(async () => fireEvent.click(button))
  expect(backupConfig).not.toHaveBeenCalled()
  expect(readConfigFromStorage()?.operatorUrl).not.toBe('https://other.test')
  expect(button).not.toBeInTheDocument()
  expect(await screen.findByText(/could not save the operator/i)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Reload' })).toBeVisible()
})

it('shows a backup failure after the new operator is saved locally', async () => {
  const { button, completeReset, backupConfig } = await setup()
  const backup = Promise.withResolvers<void>()
  backupConfig.mockReturnValueOnce(backup.promise)
  completeReset()
  await act(async () => fireEvent.click(button))
  expect(readConfigFromStorage()?.operatorUrl).toBe('https://other.test')
  expect(backupConfig).toHaveBeenCalledOnce()
  expect(button).not.toBeInTheDocument()
  await act(async () => backup.reject(new Error('offline')))
  expect(await screen.findByText(/Backup to Nostr failed/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Reload' })).toBeVisible()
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
