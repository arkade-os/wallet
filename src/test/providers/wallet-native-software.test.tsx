import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useContext, useState } from 'react'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { MnemonicIdentity, SingleKey, TxType } from '@arkade-os/sdk'
import { WalletContext, WalletProvider } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { ForegroundWallet } from '../../lib/walletRuntime'
import { deriveNostrKeyFromMnemonic, setMnemonic } from '../../lib/mnemonic'
import { setPrivateKey } from '../../lib/privateKey'
import { defaultPassword } from '../../lib/constants'
import { encryptedSecretStorage } from '../../lib/arkadeCashStore'
import { syncLnurlActivity } from '../../lib/lnurlActivitySync'
import { assetSwapRepository } from '../../lib/swapRepository'
import { createSignerLink } from '../../lib/signers/link'
import { findDriver } from '../../lib/signers/drivers'
import { fakeCard, fakeDevice, recordOf } from '../lib/signers/fakes'
import { mockOperatorContextValue, mockConfigContextValue } from '../screens/mocks'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  softwareSetup: vi.fn(),
  purgeLnurl: vi.fn(),
  clearSecrets: vi.fn(),
  secrets: new Map<string, string>(),
  updateConfig: vi.fn(),
  onPayment: vi.fn(),
}))
vi.mock('../../lib/nativeBridge', () => ({
  isNativeHost: () => true,
}))
vi.mock('../../lib/secretStore', () => ({
  hasStoredSecret: () => mocks.secrets.size > 0,
  hasSecret: (key: string) => mocks.secrets.has(key),
  saveSecret: async (key: string, value: string) => {
    mocks.secrets.set(key, value)
  },
  clearSecrets: mocks.clearSecrets,
  getSecretStore: () => ({
    getItem: async (key: string) => mocks.secrets.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mocks.secrets.set(key, value)
    },
    removeItem: async (key: string) => {
      mocks.secrets.delete(key)
    },
  }),
}))
vi.mock('@arkade-os/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/sdk')>()),
  ServiceWorkerWallet: { setup: mocks.softwareSetup },
  IndexedDBWalletRepository: class {
    async getWalletState() {
      return null
    }
  },
  IndexedDBContractRepository: class {},
}))
vi.mock('../../lib/lnurlPaymentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lnurlPaymentRepository')>()),
  clearLnurlPaymentsForReset: mocks.purgeLnurl,
}))
vi.mock('../../lib/lnurlActivitySync', () => ({
  syncLnurlActivity: vi.fn(async () => ({ synced: 0, failures: [] })),
  lnurlResyncOnPayment: () => ({ cancel: vi.fn(), onPayment: mocks.onPayment }),
}))

const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
let context: React.ContextType<typeof WalletContext>
let runtime: ReturnType<typeof createRuntime>
const createRuntime = () =>
  Object.assign(Object.create(ForegroundWallet.prototype) as ForegroundWallet, {
    messages: new EventTarget(),
    clear: vi.fn().mockResolvedValue(undefined),
    clearStorage: vi.fn().mockResolvedValue(undefined),
    restore: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(async () => ({ walletInitialized: true })),
    activity: { use: vi.fn() },
    getVtxoManager: vi.fn(async () => ({ renewVtxos: async () => undefined })),
    getContractManager: vi.fn(async () => ({
      getSyncState: () => ({ lastSyncedAt: Date.now() }),
      onContractEvent: () => vi.fn(),
    })),
    getVtxos: vi.fn(async () => []),
    getBoardingUtxos: vi.fn(async () => []),
    getAddress: vi.fn(async () => 'tark1software'),
    getBoardingAddress: vi.fn(async () => 'bcrt1software'),
  })
function Capture() {
  context = useContext(WalletContext)
  return null
}
function mount() {
  function Harness() {
    const [config, setConfig] = useState<React.ContextType<typeof ConfigContext>['config']>(
      mockConfigContextValue.config,
    )
    return (
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config,
            updateConfig: (value) => {
              mocks.updateConfig(value)
              setConfig(value)
            },
          }}
        >
          <WalletProvider>
            <Capture />
          </WalletProvider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    )
  }
  return render(<Harness />)
}

/** Ends after the start of a new wallet, and sets the state once more. */
const passwordCheck = () => waitFor(() => expect(context.authState).not.toBe('unknown'))

beforeEach(() => {
  localStorage.clear()
  mocks.secrets.clear()
  vi.clearAllMocks()
  vi.stubGlobal('crypto', webcrypto)
  vi.spyOn(assetSwapRepository, 'clear').mockResolvedValue(undefined)
  mocks.clearSecrets.mockImplementation(async () => mocks.secrets.clear())
  runtime = createRuntime()
  mocks.open.mockImplementation(async ({ identity }) => Object.assign(runtime, { identity }))
  // Only the start is fake, so the wallets still take turns on their database.
  vi.spyOn(ForegroundWallet as unknown as { start: () => void }, 'start').mockImplementation(mocks.open)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('software credentials in the native wallet host', () => {
  it('refuses replacing an unsupported stored wallet before creating a signer or changing configuration', async () => {
    const wallet = JSON.stringify({
      nextRollover: 0,
      pubkey: `02${'11'.repeat(32)}`,
      signer: { type: 'external', publicKey: `02${'11'.repeat(32)}` },
    })
    localStorage.setItem('wallet', wallet)
    mocks.secrets.set('encrypted_private_key', 'existing encrypted credential')
    mount()

    await act(async () => {
      await expect(context.initWallet({ privateKey: new Uint8Array(32).fill(7) })).rejects.toThrow(
        'This build does not support the stored wallet',
      )
    })

    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(mocks.open).not.toHaveBeenCalled()
    expect(localStorage.getItem('wallet')).toBe(wallet)
    expect(mocks.secrets.get('encrypted_private_key')).toBe('existing encrypted credential')
  })

  it('creates an HD mnemonic wallet in the foreground and reopens it with the same encrypted credentials', async () => {
    await setMnemonic(mnemonic, 'fixture password')
    mount()
    await act(() => context.initWallet({ mnemonic, walletMode: 'hd' }))
    await passwordCheck()
    expect(mocks.open).toHaveBeenCalledWith(
      expect.objectContaining({ walletMode: 'hd', identity: expect.any(MnemonicIdentity) }),
    )
    expect(context.svcWallet).toBe(runtime)
    const publicKey = context.wallet.pubkey
    await act(() => context.lockWallet())
    await act(() => context.unlockWallet('fixture password'))
    expect(context.wallet.pubkey).toBe(publicKey)
    expect(context.authState).toBe('authenticated')
    expect(mocks.open.mock.calls.every(([config]) => config.walletMode === 'hd')).toBe(true)
    expect(mocks.secrets.get('encrypted_mnemonic')).toBeTruthy()
    expect(localStorage.getItem('encrypted_mnemonic')).toBeNull()
    expect(mocks.softwareSetup).not.toHaveBeenCalled()
  })

  it('restores mnemonic HD addresses through the same foreground runtime', async () => {
    await setMnemonic(mnemonic, 'restore password')
    mount()
    await act(() => context.initWallet({ mnemonic, walletMode: 'hd', restoring: true }))
    expect(runtime.restore).toHaveBeenCalledTimes(1)
    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ walletMode: 'hd' }))
  })

  it('keeps raw-key software wallets static and requires their password after a manual lock', async () => {
    const privateKey = new Uint8Array(32).fill(7)
    await setPrivateKey(privateKey, 'key password')
    mount()
    await act(() => context.initWallet({ privateKey, walletMode: 'hd' }))
    await passwordCheck()
    expect(mocks.open).toHaveBeenCalledWith(
      expect.objectContaining({ walletMode: 'static', identity: expect.any(SingleKey) }),
    )
    await act(() => context.lockWallet())
    await act(async () => {
      await expect(context.unlockWallet('wrong password')).rejects.toThrow()
    })
    expect(context.authState).toBe('locked')
    await act(() => context.unlockWallet('key password'))
    await waitFor(() => expect(context.authState).toBe('authenticated'))
    expect(mocks.secrets.get('encrypted_private_key')).toBeTruthy()
    expect(localStorage.getItem('encrypted_private_key')).toBeNull()
    expect(mocks.softwareSetup).not.toHaveBeenCalled()
  })
})

it('shows what the database holds, so that an outage hides nothing', async () => {
  const offline = vi.fn().mockRejectedValue(new Error('offline'))
  const key = { arkTxid: 'a'.repeat(64), boardingTxid: '', commitmentTxid: '' }
  const received = { key, type: TxType.TxReceived, amount: 700, createdAt: 1, settled: true }
  Object.assign(runtime, {
    getVtxos: offline,
    getActivityHistory: offline,
    getBalance: offline,
    reader: async () => ({
      getVtxos: async () => [{ value: 700 }],
      getActivityHistory: async () => [{ id: 'row', txs: [received], amount: 700, createdAt: 1, settled: true }],
      arkadeCash: async () => ({ action: 'activities', activities: [] }),
      getBalance: async () => ({ total: 700, available: 700, unrolled: 0, assets: [], availableAssets: [] }),
    }),
  })
  mount()
  await act(() => context.initWallet({ mnemonic }))
  await act(() => context.reloadWallet())
  expect(context).toMatchObject({ balance: 700, vtxos: { spendable: [{ value: 700 }] }, txs: [{ amount: 700 }] })
  expect(context).toMatchObject({ dataReady: true, loadError: null })
})

describe('hardware wallets in the native host', () => {
  const credentials = () => {
    const card = fakeCard()
    const device = fakeDevice({ card })
    const driver = findDriver('satochip')!
    vi.spyOn(driver, 'transports').mockImplementation(device.driver.transports)
    vi.spyOn(driver, 'open').mockImplementation(device.driver.open)
    const signer = { ...recordOf(card), driver: driver.id }
    return { signer, link: createSignerLink({ driver, network: 'regtest' }), device }
  }

  it('opens and restarts in static mode, with no background signatures or local secrets', async () => {
    const { signer, link, device } = credentials()
    const renewVtxos = vi.fn(async () => undefined)
    runtime.getVtxoManager.mockResolvedValue({ renewVtxos })
    mount()
    await act(() => context.initWallet({ signer, link, restoring: true }))
    await passwordCheck()
    expect(context.signerLink).toBe(link)
    expect(context.wallet).toMatchObject({ signer, pubkey: signer.publicKey, network: 'regtest' })
    expect(JSON.parse(localStorage.getItem('wallet')!)).toMatchObject({ signer })
    expect(runtime.restore).toHaveBeenCalledOnce()
    await act(() => context.restartWallet())
    expect(mocks.open).toHaveBeenCalledTimes(2)
    for (const [options] of mocks.open.mock.calls) {
      expect(options).toMatchObject({ settlementConfig: false, walletMode: 'static' })
      expect(options.identity.toHex).toBeUndefined()
    }
    expect(renewVtxos).not.toHaveBeenCalled()
    expect(syncLnurlActivity).not.toHaveBeenCalled()
    expect(device.log).toEqual([])
    expect(mocks.secrets.size).toBe(0)
    expect(localStorage.getItem('arkade-cash')).toBeNull()
    await expect(context.issueCash!(1)).rejects.toThrow('Unlock')
  })

  it('opens the saved record without a password or a device', async () => {
    const { signer, device } = credentials()
    device.card = undefined
    localStorage.setItem(
      'wallet',
      JSON.stringify({ signer, pubkey: signer.publicKey, network: 'regtest', nextRollover: 0 }),
    )
    mount()
    await waitFor(() => expect(context.authState).toBe('passwordless'))
    await act(() => context.unlockWallet(defaultPassword))
    expect(context.initialized).toBe(true)
    expect(context.signerLink?.driver.id).toBe(signer.driver)
    expect(device.log).toEqual([])
    expect(mocks.open).toHaveBeenCalledOnce()
  })

  it('saves a new device binding only for the current link and the same public key', async () => {
    const { signer, link, device } = credentials()
    mount()
    await act(() => context.initWallet({ signer, link }))
    device.card = fakeCard({ identity: 'replacement' })
    const replacing = link.run('Connect', () => link.connect())
    await waitFor(() => expect(link.getSnapshot().prompt?.kind).toBe('pin'))
    const pin = link.getSnapshot().prompt
    if (pin?.kind === 'pin') pin.submit(device.card.pin!)
    await waitFor(() => expect(link.getSnapshot().prompt?.kind).toBe('other-signer'))
    expect(context.wallet.signer).toEqual(signer)
    await act(async () => {
      const approval = link.getSnapshot().prompt
      if (approval?.kind === 'other-signer') approval.accept()
      await replacing
    })
    const expected = { ...signer, driverState: recordOf(device.card).driverState }
    expect(context.wallet.signer).toEqual(expected)
    expect(JSON.parse(localStorage.getItem('wallet')!).signer).toEqual(expected)
  })

  it('closes the superseded link when another start takes over', async () => {
    const { signer, link } = credentials()
    const close = vi.spyOn(link, 'close')
    const replacement = createSignerLink({ driver: link.driver, network: 'regtest' })
    mount()
    await act(async () => {
      await Promise.all([context.initWallet({ signer, link }), context.initWallet({ signer, link: replacement })])
    })
    expect(close).toHaveBeenCalledOnce()
    expect(context.signerLink).toBe(replacement)
    expect(mocks.updateConfig).toHaveBeenCalledOnce()
  })

  it('keeps a software key out of a hardware profile', async () => {
    const { signer, link } = credentials()
    mocks.secrets.set('encrypted_mnemonic', 'existing encrypted credential')
    mount()
    await act(() => expect(context.initWallet({ signer, link })).rejects.toMatchObject({ kind: 'unsupported' }))
    expect(mocks.open).not.toHaveBeenCalled()
    expect(mocks.secrets.size).toBe(1)
    expect(context.wallet.signer).toBeUndefined()
  })

  it('refreshes Executor watches on resume, without asking for the device', async () => {
    const { signer, link, device } = credentials()
    const refresh = vi.spyOn(runtime, 'refreshExecutorWatches').mockResolvedValue(undefined)
    mount()
    await act(() => context.initWallet({ signer, link }))
    window.dispatchEvent(new Event('arkade-native-resumed'))
    expect(refresh).toHaveBeenCalledOnce()
    expect(device.log).toEqual([])
    await act(() => context.lockWallet())
    window.dispatchEvent(new Event('arkade-native-resumed'))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('leaves neither a half wallet nor a session when opening fails', async () => {
    const { signer, link } = credentials()
    const close = vi.spyOn(link, 'close')
    runtime.getStatus.mockRejectedValueOnce(new Error('start failed'))
    mount()
    await act(() => expect(context.initWallet({ signer, link })).rejects.toThrow('start failed'))
    expect(close).toHaveBeenCalled()
    expect(context.signerLink).toBeUndefined()
    expect(context.wallet.signer).toBeUndefined()
    expect(localStorage.getItem('wallet')).toBeNull()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it.each(['lock', 'reset', 'restart', 'backup', 'pause', 'unmount'] as const)(
    '%s cancels a PIN request without waiting for the card',
    async (operation) => {
      const { signer, link } = credentials()
      const view = mount()
      await act(() => context.initWallet({ signer, link }))
      const action = vi.fn()
      const result = link.run('Test', action).catch((error) => error)
      await waitFor(() => expect(link.getSnapshot().prompt?.kind).toBe('pin'))
      window.dispatchEvent(new Event('arkade-native-inactive'))
      expect(link.getSnapshot().prompt?.kind).toBe('pin')
      if (operation === 'pause') window.dispatchEvent(new Event('arkade-native-paused'))
      if (operation === 'unmount') view.unmount()
      if (operation === 'lock') await act(() => context.lockWallet())
      if (operation === 'reset') await act(() => context.resetWallet())
      if (operation === 'restart') await act(() => context.restartWallet())
      if (operation === 'backup') await act(() => context.suspendWallet(async () => {}))
      expect(link.getSnapshot().prompt).toBeUndefined()
      await expect(result).resolves.toMatchObject({ kind: 'cancelled' })
      expect(action).not.toHaveBeenCalled()
    },
  )
})

describe('messages of the native wallet', () => {
  const coin = { value: 700 }
  const contractEvent = (type: string) => ({ type: 'CONTRACT_EVENT', payload: { event: { type } } })
  const coins = (type: string, payload: object) => ({ type, payload })

  it('stops polling, drops a pending reload and ignores later payments after unmount', async () => {
    vi.useFakeTimers()
    const reader = vi.spyOn(runtime, 'reader')
    const view = mount()
    await act(() => context.initWallet({ mnemonic }))
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    reader.mockClear()
    runtime.getStatus.mockClear()

    const send = (values: (typeof coin)[]) =>
      runtime.messages.dispatchEvent(new MessageEvent('message', { data: coins('UTXO_UPDATE', { coins: values }) }))
    send([])
    view.unmount()
    send([coin])
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(runtime.getStatus).not.toHaveBeenCalled()
    expect(reader).not.toHaveBeenCalled()
    expect(mocks.onPayment).not.toHaveBeenCalled()
    expect(runtime.clear).toHaveBeenCalledOnce()
  })

  it.each([
    ['a payment', 1, 1, contractEvent('vtxo_received'), coins('VTXO_UPDATE', { newVtxos: [coin], spentVtxos: [] })],
    ['a deposit', 1, 1, coins('UTXO_UPDATE', { coins: [coin] }), contractEvent('vtxo_received')],
    ['a spent coin', 1, 0, contractEvent('vtxo_spent'), coins('VTXO_UPDATE', { newVtxos: [], spentVtxos: [coin] })],
    ['the first answer of the chain', 1, 0, coins('UTXO_UPDATE', { coins: [] })],
    ['a new connection', 0, 0, contractEvent('connection_reset')],
  ])('for %s: %i reload, %i LNURL sync', async (_, reloads, syncs, ...messages) => {
    vi.useFakeTimers()
    const reader = vi.spyOn(runtime, 'reader')
    mount()
    await act(() => context.initWallet({ mnemonic }))
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    reader.mockClear()
    for (const data of messages) runtime.messages.dispatchEvent(new MessageEvent('message', { data }))
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(reader).toHaveBeenCalledTimes(reloads)
    expect(mocks.onPayment).toHaveBeenCalledTimes(syncs)
  })
})

describe('resetting the native wallet', () => {
  const voucher = { id: 'voucher', action: 'issued', amount: 700, issues: [], claims: [], createdAt: 1 }
  beforeEach(async () => {
    await setMnemonic(mnemonic, defaultPassword)
    await encryptedSecretStorage(deriveNostrKeyFromMnemonic(mnemonic, false)).save([voucher as never])
    mount()
    await act(() => context.initWallet({ mnemonic }))
    await waitFor(() => expect(context.authState).toBe('passwordless'))
    expect(context.cashRecords).toMatchObject([voucher])
  })

  it('wipes the databases while the wallet record still exists', async () => {
    const wiped: string[] = []
    const wipe = (database: string) => async () => {
      expect(localStorage.getItem('wallet')).not.toBeNull()
      expect(mocks.secrets.size).toBe(1)
      wiped.push(database)
    }
    runtime.clearStorage.mockImplementation(wipe('wallet'))
    vi.mocked(assetSwapRepository.clear).mockImplementationOnce(wipe('swaps'))
    await act(() => context.resetWallet())
    expect(wiped).toEqual(['wallet', 'swaps'])
    expect(localStorage.getItem('wallet')).toBeNull()
    expect(mocks.secrets.size).toBe(0)
    expect(context.cashRecords).toEqual([])
  })

  it.each<[string, () => Mock]>([
    ['the Lightning payments', () => mocks.purgeLnurl],
    ['the wallet database', () => runtime.clearStorage],
    ['the swaps', () => vi.mocked(assetSwapRepository.clear)],
    ['the credentials', () => mocks.clearSecrets],
  ])('lets the wallet run on when it cannot remove %s', async (_, wipe) => {
    wipe().mockRejectedValueOnce(new Error('reset failed'))
    runtime = createRuntime()
    await act(() => expect(context.resetWallet()).rejects.toThrow('reset failed'))
    expect(context.svcWallet).toBe(runtime)
    expect(runtime.restore).toHaveBeenCalledOnce()
    expect(context).toMatchObject({ authState: 'passwordless', initialized: true, cashRecords: [voucher] })
    expect(vi.mocked(syncLnurlActivity).mock.lastCall?.[2]?.signal?.aborted).toBe(false)
  })
})

describe('one native wallet at a time', () => {
  const password = 'fixture password'
  const failStart = {
    'the coin manager': () => runtime.getVtxoManager.mockRejectedValueOnce(new Error('start failed')),
    'the status': () => runtime.getStatus.mockRejectedValueOnce(new Error('start failed')),
    'the voucher store': () => {
      const { setItem } = Storage.prototype
      const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
        if (key !== 'arkade-cash') return setItem.call(this, key, value)
        spy.mockRestore()
        throw new Error('start failed')
      })
    },
  }

  it.each(Object.keys(failStart) as (keyof typeof failStart)[])(
    'closes the wallet when %s fails at the start, and can unlock again',
    async (step) => {
      await setMnemonic(mnemonic, password)
      mount()
      await act(() => context.initWallet({ mnemonic }))
      await passwordCheck()
      await act(() => context.lockWallet())
      expect(runtime.clear).toHaveBeenCalledOnce()

      const failing = (runtime = createRuntime())
      failStart[step]()
      await act(() => expect(context.unlockWallet(password)).rejects.toThrow('start failed'))
      expect(failing.clear).toHaveBeenCalledOnce()
      expect(context.svcWallet).toBeUndefined()
      expect(context).toMatchObject({ authState: 'locked', initialized: false })

      runtime = createRuntime()
      await act(() => context.unlockWallet(password))
      expect(context.svcWallet).toBe(runtime)
      expect(context).toMatchObject({ authState: 'authenticated', initialized: true })
    },
  )

  it('leaves a new user in the setup when the first start fails', async () => {
    mount()
    failStart['the status']()
    await act(() => expect(context.initWallet({ mnemonic })).rejects.toThrow('start failed'))
    expect(runtime.clear).toHaveBeenCalledOnce()
    expect(context).toMatchObject({ authState: 'authenticated', initialized: false })
    expect(context.wallet.pubkey).toBeUndefined()
  })

  it.each([
    [password, 'locked'],
    [defaultPassword, 'passwordless'],
  ])('offers the unlock again after a failed restart (%s: %s)', async (secret, authState) => {
    await setMnemonic(mnemonic, secret)
    mount()
    await act(() => context.initWallet({ mnemonic }))
    mocks.open.mockRejectedValueOnce(new Error('start failed'))
    await act(() => expect(context.restartWallet()).rejects.toThrow('start failed'))
    expect(runtime.clear).toHaveBeenCalledOnce()
    expect(context.svcWallet).toBeUndefined()
    expect(context).toMatchObject({ authState, initialized: false })
  })

  it.each([
    ['passwordless', undefined],
    ['passwordless', 'USER_CANCELLED'],
    ['authenticated', 'WRITE_FAILED'],
  ])(
    'closes a wallet for an export and brings it back in the same state (%s, failure: %s)',
    async (authState, failure) => {
      await setMnemonic(mnemonic, authState === 'passwordless' ? defaultPassword : password)
      mount()
      await act(() => context.initWallet({ mnemonic }))
      await passwordCheck()
      if (authState === 'authenticated') {
        await act(() => context.lockWallet())
        runtime = createRuntime()
        await act(() => context.unlockWallet(password))
      }
      await waitFor(() => expect(context).toMatchObject({ authState, initialized: true }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      const opened = mocks.open.mock.calls.length
      const closed = runtime
      runtime = createRuntime()
      const exportState = async () => {
        expect(closed.clear).toHaveBeenCalledOnce()
        closed.getStatus.mockClear()
        closed.getVtxos.mockClear()
        closed.messages.dispatchEvent(new MessageEvent('message', { data: { type: 'VTXO_UPDATE' } }))
        vi.advanceTimersByTime(5_000)
        expect(closed.getStatus).not.toHaveBeenCalled()
        expect(closed.getVtxos).not.toHaveBeenCalled()
        expect(mocks.open).toHaveBeenCalledTimes(opened)
        if (failure) throw new Error(failure)
        return 'saved'
      }
      const result = await act(() => context.suspendWallet(exportState).catch((error) => error.message))
      vi.useRealTimers()
      expect(result).toBe(failure ?? 'saved')
      expect(mocks.open).toHaveBeenCalledTimes(opened + 1)
      expect(context.svcWallet).toBe(runtime)
      expect(context).toMatchObject({ authState, initialized: true })
    },
  )

  it.each([
    [password, 'locked'],
    [defaultPassword, 'passwordless'],
  ])('keeps the result of an export when the wallet cannot open again (%s: %s)', async (secret, authState) => {
    await setMnemonic(mnemonic, secret)
    mount()
    await act(() => context.initWallet({ mnemonic }))
    mocks.open.mockRejectedValueOnce(new Error('start failed'))
    await act(() => expect(context.suspendWallet(async () => 'saved')).resolves.toBe('saved'))
    expect(context.svcWallet).toBeUndefined()
    expect(context).toMatchObject({ authState, initialized: false })
  })

  it('stays locked when the lock comes during an export', async () => {
    mount()
    await act(() => context.initWallet({ mnemonic }))
    await act(async () => {
      let locked: Promise<void> | undefined
      await context.suspendWallet(async () => {
        locked = context.lockWallet()
      })
      await locked
    })
    expect(mocks.open).toHaveBeenCalledOnce()
    expect(context.svcWallet).toBeUndefined()
    expect(context).toMatchObject({ authState: 'locked', initialized: false })
  })

  it('closes the first of two overlapping starts and shows only the second', async () => {
    const first = runtime
    mocks.open.mockImplementationOnce(async ({ identity }) => {
      runtime = createRuntime()
      return Object.assign(first, { identity })
    })
    mount()
    await act(() => Promise.all([context.initWallet({ mnemonic }), context.initWallet({ mnemonic })]))
    expect(first.clear).toHaveBeenCalledOnce()
    expect(runtime.clear).not.toHaveBeenCalled()
    expect(context.svcWallet).toBe(runtime)
    expect(context.initialized).toBe(true)
  })

  it('stays locked when the lock comes while the wallet is still opening', async () => {
    let locked: Promise<void> | undefined
    mocks.open.mockImplementationOnce(async ({ identity }) => {
      locked = context.lockWallet()
      return Object.assign(runtime, { identity })
    })
    mount()
    await act(async () => {
      await context.initWallet({ mnemonic })
      await locked
    })
    expect(runtime.clear).toHaveBeenCalled()
    expect(context.svcWallet).toBeUndefined()
    expect(context).toMatchObject({ authState: 'locked', initialized: false })
  })
})
