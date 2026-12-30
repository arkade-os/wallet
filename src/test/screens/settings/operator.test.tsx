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
import { ReceiverClaimsContext } from '../../../providers/receiverClaims'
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
const url = 'https://other.test'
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

const setup = async (beforeLock?: () => Promise<void>, claimsClear = () => true) => {
  const request = vi.fn(async (_: string, run: () => Promise<void>) => {
    await beforeLock?.()
    return run()
  })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
  const svcWallet = { identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(17) } }
  const resetWallet = vi.fn().mockRejectedValue(new Error('stop before reload'))
  const backupConfig = vi.fn().mockRejectedValue(new Error('backup failed'))
  vi.spyOn(operator, 'getOperatorInfo').mockResolvedValue({ ...operator.emptyOperatorInfo, network: 'signet', url })
  const wallet = { ...mockWalletContextValue.wallet, pubkey: 'stored-pubkey', network: 'regtest' }
  localStorage.setItem('wallet', JSON.stringify({ pubkey: wallet.pubkey, instanceId: 'original' }))
  const context = { ...mockWalletContextValue, wallet, resetWallet, svcWallet, walletLoaded: true, initialized: true }
  const claims = {
    claimsClear,
    claimable: new Set<string>(),
    held: new Map(),
    openClaim: vi.fn(),
    collect: vi.fn(),
    remember: vi.fn(),
  }
  const app = (dataReady: boolean, session = claims) => (
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, screen: Pages.Settings }}>
      <OptionsContext.Provider value={{ ...mockOptionsContextValue, option: SettingsOptions.Operator }}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <WalletContext.Provider value={{ ...context, dataReady } as any}>
            <ConfigProvider>
              <BackupContext.Provider value={{ ...mockBackupContextValue, backupConfig }}>
                <ToastProvider>
                  <ReceiverClaimsContext.Provider value={session}>
                    <App />
                  </ReceiverClaimsContext.Provider>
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
  const replaceSession = () => rerender(app(true, { ...claims, claimsClear: () => false }))
  return { input, button, resetWallet, completeReset, backupConfig, request, unmount, replaceSession }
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
  expect(downloadAction()).toBeVisible()
  expect(archiveAction()).toBeNull()
})

it.each([false, true])('checks activity missing from an older tab’s list (damaged %s)', async (damaged) => {
  const { button, resetWallet } = await setup()
  taxiWallet.activity.record(refund)
  const key = Object.keys(localStorage).find((key) => key.startsWith('taxiActivity:'))!
  expect(key).toBeDefined()
  localStorage.setItem('taxiActivity', '[]')
  if (damaged) localStorage.setItem(key, '{')
  await act(async () => fireEvent.click(button))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(damaged ? /Couldn't check/ : /Activity/)
  expect(localStorage.getItem(key)).toBeTruthy()
})

const legacy = { ...refund, expectedReleaseTxid: undefined, releaseTxid: '44'.repeat(32) }
const archiveAction = () => screen.queryByRole('button', { name: 'Archive and switch' })
const downloadAction = () => screen.queryByRole('button', { name: 'Save a private copy' })

const startArchive = async (claimsClear = () => true) => {
  localStorage.setItem('taxiActivity', JSON.stringify([{ ...legacy, secret: 'private-key' }]))
  const view = await setup(undefined, claimsClear)
  await act(async () => fireEvent.click(view.button))
  return view
}

const saveCopy = async () => {
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  await act(async () => fireEvent.click(downloadAction()!))
  const link = download.mock.contexts[0]
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Expected an archive download')
  expect(link.download).toMatch(/\.json$/)
  return decodeURIComponent(link.href.split(',')[1])
}

const chooseCopy = async (contents: string) => {
  const file = new File([contents], 'refunds.json')
  Object.defineProperty(file, 'text', { value: async () => contents })
  const input = screen.getByLabelText('Select saved copy', { selector: 'input' })
  await act(async () => fireEvent.change(input, { target: { files: [file] } }))
}

it('drops an archive on claim session replacement without asking the operator again', async () => {
  const { replaceSession, resetWallet } = await startArchive()
  await chooseCopy(await saveCopy())
  expect(archiveAction()).toBeVisible()
  replaceSession()
  expect(archiveAction()).toBeNull()
  expect(await screen.findByText('Operator found')).toBeVisible()
  expect(operator.getOperatorInfo).toHaveBeenCalledOnce()
  expect(resetWallet).not.toHaveBeenCalled()
})

it('cancels a switch queued by a previous claim session without losing operator info', async () => {
  const wait = Promise.withResolvers<void>()
  const { button, replaceSession, resetWallet, request } = await setup(() => wait.promise)
  await act(async () => fireEvent.click(button))
  expect(request).toHaveBeenCalledOnce()
  replaceSession()
  await act(async () => wait.resolve())
  expect(resetWallet).not.toHaveBeenCalled()
  expect(button).toBeEnabled()
  expect(operator.getOperatorInfo).toHaveBeenCalledOnce()
})

it.each(['missing', 'different'])('asks for a reload when the saved wallet is %s', async (owner) => {
  const { button, resetWallet } = await setup()
  localStorage.setItem('taxiActivity', JSON.stringify([legacy]))
  if (owner === 'missing') localStorage.removeItem('wallet')
  else localStorage.setItem('wallet', JSON.stringify({ pubkey: 'another-pubkey' }))
  await act(async () => fireEvent.click(button))
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Reload before switching operators/)
  expect(downloadAction()).toBeNull()
  expect(resetWallet).not.toHaveBeenCalled()
})

it('requires a matching saved copy and an explicit switch without verifying the refund', async () => {
  const { resetWallet } = await startArchive()
  expect(archiveAction()).toBeNull()
  expect(screen.getByText(/checks the file locally/)).toBeVisible()
  const copy = await saveCopy()
  expect(copy).not.toContain('private-key')
  const saved = JSON.parse(copy)
  expect(saved).toMatchObject({
    status: 'unverified',
    refunds: [{ transferId: legacy.transferId, reportedReleaseTxid: legacy.releaseTxid }],
  })
  expect(saved.refunds[0].releaseTxid).toBeUndefined()
  await chooseCopy(copy.replace('old-payment', 'new-payment'))
  expect(archiveAction()).toBeNull()
  expect(screen.getByText(/does not match/)).toBeVisible()
  await chooseCopy(copy)
  expect(screen.getByText(/The payouts remain unverified/)).toBeVisible()
  expect(screen.queryByText(/checks the file locally/)).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText(url)).toBeVisible()
  await act(async () => fireEvent.keyUp(document.body, { key: 'Enter' }))
  expect(resetWallet).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(archiveAction()!))
  expect(resetWallet).toHaveBeenCalledOnce()
  expect(taxiWallet.activity.unresolved('regtest')).toMatchObject([{ transferId: legacy.transferId }])
})

it.each([
  ['receiver', 'refunded', 'receiver'],
  ['receiver', 'recovered', 'receiver'],
  ['sender', 'recovered', 'sender'],
  ['sender', 'recovered', undefined],
] as const)('requires a saved copy for an older %s payout (%s, returnsTo %s)', async (role, state, returnsTo) => {
  const prior = { ...legacy, state, role, returnsTo }
  localStorage.setItem('taxiActivity', JSON.stringify([prior]))
  const { button, resetWallet } = await setup()
  await act(async () => fireEvent.click(button))
  expect(archiveAction()).toBeNull()
  expect(downloadAction()).toBeVisible()
  const copy = await saveCopy()
  expect(JSON.parse(copy)).toMatchObject({
    status: 'unverified',
    refunds: [{ role, reportedReleaseTxid: prior.releaseTxid }],
  })
  await chooseCopy(copy)
  expect(resetWallet).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(archiveAction()!))
  expect(resetWallet).toHaveBeenCalledOnce()
  expect(taxiWallet.activity.unresolved('regtest')[0].releaseTxid).toBeUndefined()
})

it.each([
  ['receiver', undefined],
  ['receiver', refund.expectedReleaseTxid],
  ['sender', undefined],
  ['sender', refund.expectedReleaseTxid],
] as const)('never archives a live %s collection (%s)', async (role, id) => {
  const held = {
    ...refund,
    role,
    returnsTo: role,
    state: 'recovered',
    expectedReleaseTxid: id,
    reportedReleaseTxid: id,
  }
  localStorage.setItem('taxiActivity', JSON.stringify([held]))
  const { button, resetWallet } = await setup()
  await act(async () => fireEvent.click(button))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(downloadAction()).toBeNull()
  expect(archiveAction()).toBeNull()
})

it('keeps the destination editable after cancellation and asks for a fresh copy', async () => {
  const { resetWallet } = await startArchive()
  await chooseCopy(await saveCopy())
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
  expect(screen.getByRole('textbox')).toHaveValue(url)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Connect to operator' })))
  expect(downloadAction()).toBeVisible()
  expect(archiveAction()).toBeNull()
  expect(resetWallet).not.toHaveBeenCalled()
})

it.each([
  ['direct send', () => localStorage.setItem(direct, '{}')],
  ['asset payment', () => localStorage.setItem(asset, payment)],
  ['input reservation', () => localStorage.setItem('taxi-input-reservations:regtest:taxi:' + sender, '[]')],
  ['collection', () => localStorage.setItem('taxi-collect-reservations:regtest:taxi:' + sender, '[]')],
  ['changed refund', () => localStorage.setItem('taxiActivity', JSON.stringify([{ ...legacy, units: '200' }]))],
  ['signed payout', () => taxiWallet.activity.record(refund)],
  ['new delivery', () => taxiWallet.activity.record({ ...refund, role: 'receiver', state: 'locked' })],
  ['new wallet', () => localStorage.setItem('wallet', JSON.stringify({ pubkey: 'stored-pubkey', instanceId: 'new' }))],
] as const)('rejects the saved exception after a %s arrives while waiting for the lock', async (_label, change) => {
  const { resetWallet, request } = await startArchive()
  await chooseCopy(await saveCopy())
  request.mockImplementationOnce(async (_key, run) => {
    change()
    await run()
  })
  await act(async () => fireEvent.click(archiveAction()!))
  expect(resetWallet).not.toHaveBeenCalled()
  expect(archiveAction()).toBeNull()
  expect(localStorage.getItem('taxiActivity')).toBeTruthy()
})

it('refuses active claims both before export and during reset', async () => {
  let clear = false
  const view = await startArchive(() => clear)
  expect(downloadAction()).toBeNull()
  clear = true
  await act(async () => fireEvent.click(view.button))
  await chooseCopy(await saveCopy())
  view.resetWallet.mockImplementationOnce(async (check) => {
    clear = false
    check()
  })
  await act(async () => fireEvent.click(archiveAction()!))
  expect(view.backupConfig).not.toHaveBeenCalled()
  expect(screen.getByTestId('error-message')).toHaveTextContent(/Activity/)
  expect(localStorage.getItem('taxiActivity')).toBeTruthy()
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
