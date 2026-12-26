// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  ArkAddress,
  ArkadeCash,
  arkadeCashId,
  FetchError,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  RestOperatorProvider,
  SingleKey,
  TxType,
  Wallet,
  type ArkadeCashRecord,
  type OperatorInfo,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { issue } from '../../lib/arkadeCash'
import { ForegroundWallet, watchWalletPayments } from '../../lib/walletRuntime'
import { createSignerLink } from '../../lib/signers/link'
import { signerIdentity } from '../../lib/signers/identity'
import { fakeCard, fakeDevice, recordOf, secretOf } from './signers/fakes'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  wipe: vi.fn(async () => {}),
  consoleError: vi.fn(),
  chain: {
    getCoins: (async () => []) as (address: string) => Promise<unknown[]>,
    getTransactions: (async () => []) as (address: string) => Promise<unknown[]>,
    getTxOutspends: async () => [{ spent: false }],
    getChainTip: async () => ({ height: 1, time: 1, hash: '' }),
    watchAddresses: async () => () => {},
  },
}))
vi.mock('../../lib/nativeRepositories', () => ({
  openNativeRepositories: mocks.open,
  clearNativeRepositories: mocks.wipe,
}))
vi.mock('../../lib/logs', () => ({ consoleError: mocks.consoleError }))
vi.mock('../../lib/electrum', () => ({ electrumProvider: () => mocks.chain }))

const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const operatorUrl = 'http://localhost:7070'
const operatorKey = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const operatorInfo = {
  signerPubkey: `02${operatorKey}`,
  forfeitPubkey: `02${operatorKey}`,
  vtxoTreeExpiry: 144n,
  unilateralExitDelay: 144n,
  boardingExitDelay: 144n,
  network: 'mutinynet',
  dust: 1000n,
  forfeitAddress: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  checkpointTapscript: `039d0440b27520${operatorKey}ac`,
  deprecatedSigners: [],
  digest: '00'.repeat(32),
  fees: {
    intentFee: { offchainInput: '0', offchainOutput: '0', onchainInput: '0', onchainOutput: '0' },
    txFeeRate: '0',
  },
  serviceStatus: {},
  sessionDuration: 60n,
  utxoMaxAmount: -1n,
  utxoMinAmount: 1000n,
  vtxoMaxAmount: -1n,
  vtxoMinAmount: 1000n,
  version: '0.0.0-fixture',
} as unknown as OperatorInfo

let walletRepository: InMemoryWalletRepository
let coins: Record<string, unknown>[]
let getInfo: MockInstance<RestOperatorProvider['getInfo']>
let unsubscribe: ReturnType<typeof vi.fn>
let notify: Parameters<ForegroundWallet['notifyIncomingFunds']>[0] | undefined

beforeEach(() => {
  coins = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json({ vtxos: coins.filter(({ script }) => url.includes(script as string)), subscriptionId: 'fixture' }),
    ),
  )
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  )
  walletRepository = new InMemoryWalletRepository()
  const contractRepository = new InMemoryContractRepository()
  mocks.open.mockImplementation(async () => ({ walletRepository, contractRepository }))
  getInfo = vi.spyOn(RestOperatorProvider.prototype, 'getInfo').mockResolvedValue(operatorInfo)
  notify = undefined
  unsubscribe = vi.fn()
  vi.spyOn(ForegroundWallet.prototype, 'notifyIncomingFunds').mockImplementation(async (callback) => {
    notify = callback
    return unsubscribe as () => void
  })
})

afterEach(async () => {
  const closed = ForegroundWallet.close()
  // Closing waits for the requests in flight, and these for the time of their next attempt.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10_000)
  await closed
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mocks.open.mockReset()
  mocks.wipe.mockClear()
  mocks.consoleError.mockReset()
})

const open = (options: Partial<Parameters<typeof ForegroundWallet.open>[0]> = {}) =>
  ForegroundWallet.open({
    identity: SingleKey.fromPrivateKey(new Uint8Array(32).fill(7)),
    network: 'mutinynet',
    operatorUrl,
    walletMode: 'static',
    settlementConfig: false,
    ...options,
  })

const collect = (wallet: ForegroundWallet, posted: unknown[]) =>
  watchWalletPayments(wallet, ({ data }) => {
    if (data.type !== 'CONTRACT_EVENT') posted.push(data)
  })

describe('opening and closing', () => {
  it.each(['hd', 'static'] as const)('opens a %s software wallet over the native repositories', async (walletMode) => {
    const identity =
      walletMode === 'hd'
        ? MnemonicIdentity.fromMnemonic(mnemonic, { isMainnet: false })
        : SingleKey.fromPrivateKey(new Uint8Array(32).fill(7))
    const wallet = await open({ walletMode, identity })
    expect(mocks.open).toHaveBeenCalledWith({
      network: 'mutinynet',
      publicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
    })
    expect(await wallet.getAddress()).toMatch(/^tark1/)
    if (walletMode === 'hd') expect(await wallet.getCurrentSigningDescriptor()).toMatch(/\/0\/0\)$/)
    else expect(await wallet.getCurrentSigningDescriptor()).toBeUndefined()
    await wallet.clear()
  })

  it('keeps the stored data when it locks and wipes it only on request', async () => {
    const wallet = await open()
    const dispose = vi.spyOn(wallet, 'dispose')
    const wipe = vi.spyOn(walletRepository, 'clear')
    expect(await wallet.getStatus()).toMatchObject({ walletInitialized: true })
    await Promise.all([wallet.clear(), wallet.clear()])
    expect(await wallet.getStatus()).toMatchObject({ walletInitialized: false })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(wipe).not.toHaveBeenCalled()
    expect(mocks.wipe).not.toHaveBeenCalled()
    await expect(wallet.reload()).rejects.toThrow('locked')
    await wallet.clearStorage()
    expect(mocks.wipe.mock.calls).toEqual(mocks.open.mock.calls)
  })

  it('refuses an operator of another network before it writes to the database', async () => {
    const save = vi.spyOn(walletRepository, 'saveWalletState')
    await expect(open({ network: 'bitcoin' })).rejects.toThrow('network differs')
    expect(save).not.toHaveBeenCalled()
  })

  it('reads the chain where the service worker does', async () => {
    expect((await open()).onchainProvider).toBe(mocks.chain)
  })

  it.each(['getVtxoManager', 'deferPendingTxRecovery'] as const)('closes again when %s fails', async (step) => {
    const dispose = vi.spyOn(Wallet.prototype, 'dispose')
    vi.spyOn(Wallet.prototype, step).mockRejectedValueOnce(new Error('start failed'))
    await expect(open()).rejects.toThrow('start failed')
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(await (await open()).getStatus()).toMatchObject({ walletInitialized: true })
  })

  it('starts the manager on the wallet itself when a display read retries after an outage', async () => {
    const wallet = await open()
    const getManager = vi.spyOn(Wallet.prototype, 'getContractManager').mockRejectedValueOnce(new Error('offline'))
    const reader = await wallet.reader()
    await reader.getContractManager()
    expect(getManager.mock.contexts.at(-1) === wallet).toBe(true)
    await wallet.clear()
    await expect(reader.getContractManager()).rejects.toThrow('locked')
  })

  it('starts no contract manager again after it closed, but keeps it for the work in flight', async () => {
    const wallet = await open()
    const contracts = await wallet.getContractManager()
    let finishWork!: () => void
    const { dispose } = Wallet.prototype
    vi.spyOn(Wallet.prototype, 'dispose').mockImplementation(async function (this: Wallet) {
      await new Promise<void>((resolve) => (finishWork = resolve))
      await dispose.call(this)
    })
    const closed = wallet.clear()
    expect(await wallet.getContractManager()).toBe(contracts)
    finishWork()
    await closed
    await expect(wallet.getContractManager()).rejects.toThrow('locked')
    await expect(wallet.getVtxoManager()).rejects.toThrow('locked')
  })
})

describe('one database', () => {
  let events: string[]
  beforeEach(() => {
    events = []
    const { dispose } = Wallet.prototype
    vi.spyOn(Wallet.prototype, 'dispose').mockImplementation(async function (this: Wallet) {
      await dispose.call(this)
      events.push('closed')
    })
    const openRepositories = mocks.open.getMockImplementation()!
    mocks.open.mockImplementation(async () => {
      events.push('opening')
      return openRepositories()
    })
    mocks.wipe.mockImplementationOnce(async () => void events.push('wiped'))
  })

  it('never serves two wallets, not even when a second start begins while the first is opening', async () => {
    const [first, second] = await Promise.all([open(), open()])
    expect(events).toEqual(['opening', 'closed', 'opening'])
    expect(await first.getStatus()).toMatchObject({ walletInitialized: false })
    expect(await second.getStatus()).toMatchObject({ walletInitialized: true })
  })

  it('closes a wallet that is still opening', async () => {
    const opening = open()
    await ForegroundWallet.close()
    expect(events).toEqual(['opening', 'closed'])
    expect(await (await opening).getStatus()).toMatchObject({ walletInitialized: false })
  })

  it('is wiped only after the wallet closed', async () => {
    const wallet = await open()
    await wallet.clearStorage()
    expect(events).toEqual(['opening', 'closed', 'wiped'])
  })
})

describe('incoming payments', () => {
  it('posts the messages a service worker would, until the listener or the wallet stops', async () => {
    vi.spyOn(mocks.chain, 'getCoins').mockRejectedValue(new Error('no chain'))
    const wallet = await open()
    const posted: unknown[] = []
    const stop = collect(wallet, posted)
    await vi.waitFor(() => expect(notify).toBeDefined())
    notify!({ type: 'vtxo', newVtxos: [], spentVtxos: [] })
    notify!({ type: 'utxo', coins: [] })
    expect(posted).toEqual([
      { type: 'VTXO_UPDATE', payload: { newVtxos: [], spentVtxos: [] } },
      { type: 'UTXO_UPDATE', payload: { coins: [] } },
    ])
    stop()
    notify!({ type: 'utxo', coins: [] })
    collect(wallet, posted)
    await wallet.clear()
    notify!({ type: 'utxo', coins: [] })
    expect(posted).toHaveLength(2)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('drops a subscription that opens after the wallet closed', async () => {
    let opened!: (unsubscribe: () => void) => void
    const subscribing = vi
      .spyOn(ForegroundWallet.prototype, 'notifyIncomingFunds')
      .mockImplementation(() => new Promise((resolve) => (opened = resolve)))
    const wallet = await open()
    await vi.waitFor(() => expect(subscribing).toHaveBeenCalled())
    await wallet.clear()
    expect(unsubscribe).not.toHaveBeenCalled()
    opened(unsubscribe as () => void)
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1))
  })
})

describe('what the screen reads', () => {
  const outage = {
    operator: () => {
      getInfo.mockRejectedValue(new FetchError('offline', {}))
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    },
    chain: () => {
      vi.mocked(mocks.chain.getCoins).mockRejectedValue(new Error('no chain'))
      vi.mocked(mocks.chain.getTransactions).mockRejectedValue(new Error('no chain'))
    },
  }
  const amounts = async (reader: ForegroundWallet) => (await reader.getActivityHistory()).map(({ amount }) => amount)
  let coin: Record<string, unknown>

  beforeEach(async () => {
    const wallet = await open()
    const boarding = await wallet.getBoardingAddress()
    const deposit = {
      txid: 'b'.repeat(64),
      status: { confirmed: true, block_height: 1, block_hash: '', block_time: 50 },
    }
    vi.spyOn(mocks.chain, 'getCoins').mockImplementation(async (address) =>
      address === boarding ? [{ ...deposit, vout: 0, value: 3000 }] : [],
    )
    vi.spyOn(mocks.chain, 'getTransactions').mockImplementation(async (address) =>
      address === boarding ? [{ ...deposit, vout: [{ scriptpubkey_address: boarding, value: 3000 }] }] : [],
    )
    coin = {
      outpoint: { txid: 'a'.repeat(64), vout: 0 },
      amount: '5000',
      script: hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript),
      createdAt: '100',
      expiresAt: '4102444800',
      isPreconfirmed: true,
      isSwept: false,
      isUnrolled: false,
      isSpent: false,
      commitmentTxids: ['c'.repeat(64)],
    }
    coins = [coin]
    await wallet.reload()
    await wallet.clear()
  })

  it.each([
    ['operator', true, [5000, 3000]],
    ['chain', false, [5000]],
  ] as const)('is the stored money while the %s is away', async (away, loaded, history) => {
    outage[away]()
    const wallet = await open()
    const reader = await wallet.reader()
    expect(await reader.getVtxos()).toMatchObject([{ value: 5000 }])
    await vi.waitFor(async () =>
      expect(await reader.getBalance()).toMatchObject({ total: 8000, boarding: { total: 3000, loaded } }),
    )
    expect(await amounts(reader)).toEqual(history)
    if (away === 'chain') await expect(wallet.getBalance()).rejects.toThrow('no chain')
  })

  it('includes a coin that the operator listed only after it had announced it', async () => {
    const wallet = await open()
    await (await wallet.getContractManager()).whenBooted?.()
    coins.push({ ...coin, outpoint: { txid: 'd'.repeat(64), vout: 0 } })
    expect(await (await wallet.reader()).getVtxos()).toHaveLength(2)
  })

  it('does not wait long for an operator that never answers', async () => {
    Object.assign(coin, { isSpent: true, arkTxid: 'e'.repeat(64) })
    const wallet = await open()
    expect(await amounts(await wallet.reader())).toEqual([-5000, 5000, 3000])
    vi.useFakeTimers()
    let giveUp!: (reason: Error) => void
    const silence = new Promise<never>((_, reject) => (giveUp = reject))
    vi.stubGlobal('fetch', () => silence)
    const reading = wallet.reader().then(amounts)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await reading).toEqual([-5000, 5000, 3000])
    giveUp(new TypeError('offline'))
  })

  it('is announced as complete once the chain answers', async () => {
    vi.useFakeTimers()
    outage.chain()
    const wallet = await open()
    const posted: unknown[] = []
    collect(wallet, posted)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(posted).toEqual([])
    expect(mocks.consoleError.mock.calls).toEqual([[new Error('no chain'), 'Unable to read the on-chain coins']])

    vi.mocked(mocks.chain.getCoins).mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(posted).toEqual([{ type: 'UTXO_UPDATE', payload: { coins: [] } }])
    expect(await (await wallet.reader()).getBalance()).toMatchObject({ boarding: { loaded: true } })
  })
})

describe('an interrupted send', () => {
  it('leaves hardware recovery to a user action, even after the operator rotates its key', async () => {
    const card = fakeCard()
    const device = fakeDevice({ card })
    const link = createSignerLink({ driver: { ...device.driver, networks: ['mutinynet'] }, network: 'mutinynet' })
    const record = recordOf(card)
    link.adopt(record)
    const identity = signerIdentity(link, hex.decode(record.publicKey), 'wallet')
    await walletRepository.saveWalletState({ settings: { hasPendingTx: true } })
    const resume = vi.spyOn(Wallet.prototype, 'resumeDeferredPendingTxs')
    const first = await open({ identity, settlementConfig: false })
    expect(first.hasDeferredPendingTxRecovery).toBe(true)
    expect(hex.encode(ArkAddress.decode(await first.getAddress()).serverPubKey)).toBe(operatorKey)

    await link.close()
    device.card = undefined
    const signerPubkey = recordOf(fakeCard({ secret: secretOf(5) })).publicKey
    getInfo.mockResolvedValue({
      ...operatorInfo,
      signerPubkey,
      deprecatedSigners: [
        { pubkey: operatorInfo.signerPubkey, cutoffDate: BigInt(Math.floor(Date.now() / 1000) + 3600) },
      ],
      digest: '11'.repeat(32),
    })
    const wallet = await open({ identity, settlementConfig: false })
    expect(hex.encode(ArkAddress.decode(await wallet.getAddress()).serverPubKey)).toBe(signerPubkey.slice(2))
    expect(wallet.hasDeferredPendingTxRecovery).toBe(true)
    expect(resume).not.toHaveBeenCalled()
    expect(device.log).toEqual([])
    const submit = await wallet.getSubmitProvider()
    await expect(submit.submitTx('', [])).rejects.toThrow('recovery is required')
  })

  it.each([
    ['an outage', new FetchError('offline', {}), 0],
    ['another failure, which it logs once', new Error('refused'), 1],
  ])('blocks new sends and is retried after %s', async (_, failure, logged) => {
    vi.useFakeTimers()
    await walletRepository.saveWalletState({ settings: { hasPendingTx: true } })
    getInfo.mockResolvedValueOnce(operatorInfo).mockRejectedValue(failure)
    const wallet = await open({ settlementConfig: { vtxoThreshold: 1 } })
    const submit = await wallet.getSubmitProvider()
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(submit.submitTx('', [])).rejects.toThrow('recovery is required')

    getInfo.mockResolvedValue(operatorInfo)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(wallet.hasDeferredPendingTxRecovery).toBe(false)
    expect(mocks.consoleError).toHaveBeenCalledTimes(logged)
    await wallet.clear()
  })
})

describe('Arkade Cash requests', () => {
  const token = ArkadeCash.generate(hex.decode(operatorKey), { type: 'blocks', value: 144n }, 'tarkadecash').toString()
  const record = (id: string, txid: string): ArkadeCashRecord => ({
    id,
    action: 'claimed',
    createdAt: 1,
    outcome: 'claimed',
    issues: [],
    claims: [{ txid, amount: 700 }],
  })
  const received = (arkTxid: string, amount: number) => ({
    key: { arkTxid, boardingTxid: '', commitmentTxid: '' },
    type: TxType.TxReceived,
    amount,
    createdAt: 1,
    settled: true,
  })

  it('names a voucher without spending it', async () => {
    const wallet = await open()
    expect(await wallet.arkadeCash({ action: 'reveal', token })).toEqual({
      action: 'reveal',
      cashId: arkadeCashId(ArkadeCash.fromString(token)),
    })
    await wallet.clear()
  })

  it('hands over the voucher of a failed payment, because the money may have arrived there', async () => {
    const wallet = await open()
    const send = vi.spyOn(wallet, 'send').mockRejectedValue(new Error('no answer'))
    const { token, status } = await issue(wallet, 700)
    const { address } = send.mock.lastCall![0] as { address: string }
    expect(ArkadeCash.fromString(token!).address('tark').encode()).toBe(address)
    expect(status).toBe('unissued')
  })

  it('lists the vouchers the app knows and the ones the wallet recovered itself', async () => {
    await walletRepository.saveWalletState({
      settings: { arkadeCashRecovery: [record('recovered', 'b'.repeat(64)), { id: 'older shape' }] },
    })
    const wallet = await open()
    vi.spyOn(wallet, 'getTransactionHistory').mockResolvedValue([
      received('a'.repeat(64), 700),
      received('b'.repeat(64), 700),
      received('c'.repeat(64), 50),
    ])
    const response = await wallet.arkadeCash({ action: 'activities', records: [record('known', 'a'.repeat(64))] })
    expect(response).toMatchObject({
      action: 'activities',
      activities: [
        { id: 'arkade-cash:known:claimed', amount: 700 },
        { id: 'arkade-cash:recovered:claimed', amount: 700 },
      ],
    })
    await wallet.clear()
  })
})
