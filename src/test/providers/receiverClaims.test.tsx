import { useContext, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress } from '@arkade-os/sdk'
import { CovenantSpendBusyError } from '@arkade-taxi/client'
import type { ClaimWatch } from '@arkade-taxi/client/wallet'
import { OperatorContext } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { WalletContext } from '../../providers/wallet'
import { ReceiverClaimsContext, ReceiverClaimsProvider } from '../../providers/receiverClaims'
import { claimKey, type walletClaimWatch } from '../../lib/receiverClaims'
import { translations } from '../../lib/i18n'
import { rememberReceiverTaxi } from '../../lib/storage'
import { heldCoinFixture, heldOwnerKey, ownerKey } from '../lib/heldCoin'
import { mockOperatorContextValue, mockConfigContextValue, mockWalletContextValue } from '../screens/mocks'

const TAXI = 'https://taxi.test'
const OPERATOR = 'ab'.repeat(32)
const TRUST = vi.hoisted(() => ({ hrp: 'tark', serverKey: new Uint8Array(32).fill(1), vtxoMinAmount: 1n }))
const arkAddress = (fill: number) => new ArkAddress(TRUST.serverKey, new Uint8Array(32).fill(fill), TRUST.hrp).encode()
const OWN = arkAddress(2)
const RENEWAL = arkAddress(3)
const BOARDING = arkAddress(5)

const feed = vi.hoisted(() => ({
  claims: [] as unknown[],
  held: undefined as unknown[] | undefined,
  senderKeys: [] as (string[] | undefined)[],
  urls: [] as string[],
  subscribed: [] as string[],
  calls: [] as string[][],
  purchase: vi.fn(),
}))
const activity = vi.hoisted(() => {
  const stop = vi.fn()
  return {
    stop,
    records: [] as unknown[],
    watch: vi.fn<(network: string) => () => void>(() => stop),
    poll: vi.fn<(network: string) => Promise<void>>(async () => {}),
    release: vi.fn(),
    expected: vi.fn(),
    confirm: vi.fn(),
  }
})
const collecting = vi.hoisted(() => ({ coins: [] as unknown[], journal: [] as unknown[], collectHeld: vi.fn() }))

vi.mock('@arkade-taxi/client/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-taxi/client/wallet')>()),
  collectHeld: collecting.collectHeld,
}))

vi.mock('../../lib/receiverClaims', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/receiverClaims')>()
  return {
    ...actual,
    walletClaimWatch: (args: Parameters<typeof walletClaimWatch>[0]): ClaimWatch => ({
      ...args,
      clientFor: (url: string) =>
        ({
          subscribeClaims: ({
            receiverAddresses,
            senderKeys,
            onSnapshot,
          }: {
            receiverAddresses: string[]
            senderKeys?: string[]
            onSnapshot: (snapshot: { claims: unknown[]; held?: unknown[] }) => void
          }) => {
            feed.urls.push(url)
            feed.subscribed.push(...receiverAddresses)
            feed.calls.push([...receiverAddresses])
            feed.senderKeys.push(senderKeys)
            queueMicrotask(() => onSnapshot({ claims: feed.claims, held: feed.held }))
            return () => {}
          },
          verifyIncomingClaim: async () => ({}),
          purchase: feed.purchase,
        }) as never,
      trust: TRUST,
      spendConfig: async () => ({}) as never,
    }),
  }
})
vi.mock('../../lib/taxiActivity', () => ({
  pollTaxiActivity: activity.poll,
  watchTaxiActivity: activity.watch,
  readTaxiActivity: () => activity.records,
  useTaxiActivity: () => activity.records,
  recordTaxiActivity: () => {},
  recordTaxiRelease: activity.release,
  expectSenderRelease: activity.expected,
  confirmSenderReleases: activity.confirm,
  isTaxiReleased: () => false,
  refreshTaxiActivity: async () => {},
}))
vi.mock('../../lib/directTaxiSend', () => ({
  getPendingDirectTaxi: async () => undefined,
  taxiActivityFromPending: () => ({}),
  withTaxiPaymentLock: async (_wallet: unknown, _network: string, run: () => unknown) => run(),
}))
vi.mock('../../lib/taxiInputReservations', () => ({
  reconcileTaxiInputReservations: async () => {},
  reserveTaxiClaim: async () => {},
  collectReservations: () => ({
    list: async () => collecting.journal,
    reserve: async () => ({ release: async () => {} }),
    free: async () => {},
  }),
}))
vi.mock('../../lib/swapRepository', () => ({ unreservedCoins: async () => collecting.coins }))
vi.mock('../../screens/Wallet/Receive/ClaimSheet', () => ({
  default: ({ plan, claiming, spent, error, onClaim }: Record<string, unknown> & { onClaim: () => void }) => (
    <>
      <output data-testid='claim-error'>{error as string}</output>
      <button disabled={!plan || Boolean(claiming) || Boolean(spent)} onClick={onClaim}>
        Claim
      </button>
    </>
  ),
}))
vi.mock('../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))

const claimFor = (receiverAddress: string, transferId = 't1') => ({
  transferId,
  receiverAddress,
  state: 'locked',
  claimable: true,
  updatedAt: 1,
  claim: {
    params: { operatorKey: OPERATOR, receiverKey: '11'.repeat(32), dust: '330', paymentSats: '100', topup: '330' },
    outpoint: { txid: '22'.repeat(32), vout: 0 },
  },
})
const row = (template: string, address: string) => ({ type: 'executor', params: { template }, address })
const walletWith = (rows: () => Promise<unknown[]>) => ({
  identity: {},
  getAddress: async () => OWN,
  getContractManager: async () => ({ getContracts: async () => rows() }),
})
const asSender = {
  ...walletWith(async () => []),
  identity: { xOnlyPublicKey: async () => ownerKey },
}
const heldEntry = (transferId: string, over: Record<string, unknown> = {}) => ({
  transferId,
  owner: 'sender',
  ownerKey: heldOwnerKey,
  state: 'held',
  owedSats: '100',
  fareSats: '0',
  neededSats: '500',
  collectable: true,
  expiresAt: 2_000_000_000,
  updatedAt: 1,
  ...over,
})
const setLocks = () => Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
const heldKeys = () => screen.getByTestId('held').textContent?.split('|').filter(Boolean).sort()
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

function Claimable() {
  const { claimable } = useContext(ReceiverClaimsContext)
  return <output data-testid='claimable'>{[...claimable].join('|')}</output>
}

function Held() {
  const { held } = useContext(ReceiverClaimsContext)
  return <output data-testid='held'>{[...held.keys()].join('|')}</output>
}

const renderClaims = (
  wallet: Record<string, unknown>,
  config: Record<string, unknown> = {},
  operatorInfo: Record<string, unknown> = {},
) => {
  const operator = {
    ...mockOperatorContextValue,
    operatorInfo: { ...mockOperatorContextValue.operatorInfo, ...operatorInfo },
  }
  const tree = (overrides: Record<string, unknown> = {}) => (
    <OperatorContext.Provider value={operator as never}>
      <ConfigContext.Provider
        value={
          {
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, ...config },
            configLoaded: true,
          } as never
        }
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              wallet: { pubkey: '02' + '11'.repeat(32) },
              initialized: true,
              authState: 'authenticated',
              reloadWallet: async () => {},
              ...wallet,
              ...overrides,
            } as never
          }
        >
          <ReceiverClaimsProvider>
            <Claimable />
            <Held />
          </ReceiverClaimsProvider>
        </WalletContext.Provider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>
  )
  const view = render(tree())
  return { ...view, rerenderWith: (overrides: Record<string, unknown>) => view.rerender(tree(overrides)) }
}

const offered = () => screen.getByTestId('claimable')
const claimButton = () => screen.getByRole('button', { name: 'Claim' })

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  activity.records = []
  collecting.coins = []
  collecting.journal = []
  collecting.collectHeld.mockReset()
  Object.assign(feed, { claims: [], held: undefined, senderKeys: [], urls: [], subscribed: [], calls: [] })
  feed.purchase.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete (navigator as { locks?: unknown }).locks
})

describe('Taxi claim watch', () => {
  beforeEach(() => {
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
  })

  it('watches renewal contracts the Executor registers and refreshes when it settles', async () => {
    let rows: unknown[] = []
    feed.claims = [claimFor(RENEWAL)]
    const view = renderClaims({ svcWallet: walletWith(async () => rows), executorSettledCount: 0 })
    await waitFor(() => expect(feed.subscribed).toEqual([OWN]))
    expect(offered()).toBeEmptyDOMElement()

    rows = [row('renewal', RENEWAL), row('boarding', BOARDING)]
    view.rerenderWith({ executorSettledCount: 1 })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    expect(feed.calls).toEqual([[OWN], [OWN, RENEWAL]])
  })

  it('leaves a claim refused for a batch-registered coin unspent and claimable again', async () => {
    feed.claims = [claimFor(OWN)]
    feed.purchase
      .mockRejectedValueOnce(new CovenantSpendBusyError([`${'22'.repeat(32)}:0`], new Error('VTXO_ALREADY_REGISTERED')))
      .mockResolvedValueOnce('33'.repeat(32))
    renderClaims({ svcWallet: walletWith(async () => []) }, { autoClaimFreeTaxi: true })
    await waitFor(() => expect(claimButton()).toBeEnabled())
    expect(navigator.locks).toBeUndefined()
    expect(feed.purchase).not.toHaveBeenCalled()

    fireEvent.click(claimButton())
    await waitFor(() =>
      expect(screen.getByTestId('claim-error')).toHaveTextContent(translations.en.transaction.taxiClaimBusy),
    )
    await waitFor(() => expect(claimButton()).toBeEnabled())
    expect(offered()).toHaveTextContent(claimKey(TAXI, 't1'))

    fireEvent.click(claimButton())
    await waitFor(() => expect(offered()).toBeEmptyDOMElement())
    expect(feed.purchase).toHaveBeenCalledTimes(2)
  })
})

describe('Taxi activity', () => {
  const PAYEE = 'https://payee.test/my taxi'
  const sentThrough = (url: string, transferId = 't7', over: Record<string, unknown> = {}) => ({
    role: 'sender',
    network: mockOperatorContextValue.operatorInfo.network,
    taxiUrl: url,
    transferId,
    units: '100',
    state: 'recovered',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  })

  it('follows open transfers over the stream and polls only when the page shows again', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const view = renderClaims({ svcWallet: walletWith(async () => []) })
    await waitFor(() => expect(activity.poll).toHaveBeenCalledTimes(1))
    expect(activity.watch).toHaveBeenCalledWith(mockOperatorContextValue.operatorInfo.network)

    for (const [tick] of intervals.mock.calls.filter(([, ms]) => ms === 30_000)) act(() => (tick as () => void)())
    expect(activity.poll).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(activity.poll).toHaveBeenCalledTimes(2)

    view.unmount()
    expect(activity.stop).toHaveBeenCalledTimes(1)
  })

  it('auto-collects a free sender return and waits for wallet evidence before recording it', async () => {
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
    const previous = JSON.stringify({ [claimKey(TAXI, 'other-wallet')]: 1 })
    localStorage.setItem('taxiCollectKept', previous)
    const entry = heldEntry('t9')
    const releasedTxid = 'dd'.repeat(32)
    const released = heldEntry('t10', {
      state: 'released',
      collectable: false,
      releaseTxid: releasedTxid,
      updatedAt: 2,
    })
    collecting.coins = [heldCoinFixture('33', 1_000)]
    collecting.collectHeld.mockImplementationOnce(async ({ beforeSubmit }) => {
      beforeSubmit('ee'.repeat(32))
      return 'ee'.repeat(32)
    })
    feed.held = [entry, released, { ...entry, transferId: 't8', ownerKey: '08'.repeat(32) }]
    setLocks()

    const view = renderClaims({ svcWallet: asSender })
    await waitFor(() =>
      expect(activity.expected).toHaveBeenCalledWith(
        mockOperatorContextValue.operatorInfo.network,
        TAXI,
        entry,
        'ee'.repeat(32),
      ),
    )
    expect(activity.release).not.toHaveBeenCalled()
    const payout = { txid: 'ee'.repeat(32), vout: 1 }
    activity.records = [sentThrough(TAXI, 't9', { expectedReleaseTxid: payout.txid })]
    view.rerenderWith({ vtxos: { spendable: [payout], spent: [] } })
    expect(activity.confirm).toHaveBeenCalledWith(mockOperatorContextValue.operatorInfo.network, [payout])
    expect(collecting.collectHeld).toHaveBeenCalledOnce()
    expect(collecting.collectHeld).toHaveBeenCalledWith(expect.objectContaining({ held: entry }))
    expect(localStorage.getItem('taxiCollectKept')).toBe(previous)
    const scope = `${mockOperatorContextValue.operatorInfo.network}:http://operator.local:${'11'.repeat(32)}`
    expect(localStorage.getItem(`taxiCollectKept:${scope}`)).not.toBeNull()
  })

  it('watches a recorded payee only for free sender holds, and refreshes when a send recovers', async () => {
    activity.records = [
      sentThrough(PAYEE, 't7'),
      sentThrough(PAYEE, 't8', { state: 'recovering' }),
      sentThrough(PAYEE, 't9'),
    ]
    feed.held = [heldEntry('t7'), heldEntry('t9', { fareSats: '5' }), heldEntry('t8')]
    setLocks()
    const view = renderClaims({ svcWallet: asSender })

    await waitFor(() => expect(heldKeys()).toEqual([claimKey(PAYEE, 't7')]))
    expect(feed.urls).toEqual([PAYEE])
    expect(feed.calls).toEqual([[]])
    expect(feed.senderKeys).toEqual([[heldOwnerKey]])
    expect(offered().textContent).toBe('')

    activity.records = [sentThrough(PAYEE, 't7'), sentThrough(PAYEE, 't8'), sentThrough(PAYEE, 't9')]
    view.rerenderWith({})
    await waitFor(() => expect(heldKeys()).toEqual([claimKey(PAYEE, 't7'), claimKey(PAYEE, 't8')]))
    expect(feed.urls).toEqual([PAYEE, PAYEE])
  })

  const kept = { txid: '33'.repeat(32), vout: 0, value: 1_000 }
  const operatorKeyTweaks = [new Uint8Array(32).fill(9)]
  it.each([
    [
      'with the operator key tweaks its contract derives, which the plain read leaves out',
      async () => [{ vtxos: [{ ...kept, operatorKeyTweaks }] }],
      { ...kept, operatorKeyTweaks },
    ],
    ['with the coin it found while its contracts cannot be read', () => Promise.reject(new Error('timed out')), kept],
  ])('resumes a kept collect %s', async (_, getStoredContractsWithVtxos, coin) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
    collecting.journal = [{ id: `taxi-collect:${claimKey(TAXI, 't9')}`, outpoints: [kept], phase: 'submitting' }]
    collecting.collectHeld.mockResolvedValue('ee'.repeat(32))
    feed.held = [heldEntry('t9')]
    setLocks()
    renderClaims({
      svcWallet: {
        ...asSender,
        getVtxos: async () => [kept],
        getContractManager: async () => ({ getContracts: async () => [], getStoredContractsWithVtxos }),
      },
    })
    await settle()
    await act(() => vi.advanceTimersByTimeAsync(6_000))

    await waitFor(() => expect(collecting.collectHeld).toHaveBeenCalledOnce())
    expect(collecting.collectHeld).toHaveBeenCalledWith(expect.objectContaining({ coin }))
  })

  it('starts no collector while the operator reports no network, so no kept coin starts its bound again', async () => {
    const saved = JSON.stringify({ [claimKey(TAXI, 't1')]: 1 })
    localStorage.setItem('taxiCollectKept', saved)
    rememberReceiverTaxi({ network: '', url: TAXI, operatorKey: OPERATOR })
    feed.held = [heldEntry('t1')]
    setLocks()

    renderClaims({ svcWallet: asSender }, {}, { network: '' })
    await settle()

    expect(screen.getByTestId('held').textContent).toBe('')
    expect(localStorage.getItem('taxiCollectKept')).toBe(saved)
    expect(collecting.collectHeld).not.toHaveBeenCalled()
  })
})
