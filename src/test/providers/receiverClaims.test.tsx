import { useContext, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress } from '@arkade-os/sdk'
import { CovenantSpendBusyError, sdkAssetId } from '@arkade-taxi/client'
import type { ClaimWatch } from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
import { OperatorContext } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { WalletContext } from '../../providers/wallet'
import { ReceiverClaimsContext, ReceiverClaimsProvider } from '../../providers/receiverClaims'
import { claimKey, type walletClaimWatch } from '../../lib/receiverClaims'
import { translations } from '../../lib/i18n'
import { rememberReceiverTaxi } from '../../lib/storage'
import { mockOperatorContextValue, mockConfigContextValue, mockWalletContextValue } from '../screens/mocks'

const TAXI = 'https://taxi.test'
const OPERATOR = 'ab'.repeat(32)
const TRUST = vi.hoisted(() => ({ hrp: 'tark', serverKey: new Uint8Array(32).fill(1), vtxoMinAmount: 1n }))
const arkAddress = (fill: number) => new ArkAddress(TRUST.serverKey, new Uint8Array(32).fill(fill), TRUST.hrp).encode()
const OWN = arkAddress(2)
const RENEWAL = arkAddress(3)
const ROTATED = arkAddress(4)
const BOARDING = arkAddress(5)

const feed = vi.hoisted(() => ({
  claims: [] as unknown[],
  held: undefined as unknown[] | undefined,
  senderKeys: [] as (string[] | undefined)[],
  urls: [] as string[],
  subscribed: [] as string[],
  calls: [] as string[][],
  streams: [] as { url: string; open: boolean }[],
  failToStart: false,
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
  }
})

const collecting = vi.hoisted(() => ({ coins: [] as unknown[], journal: [] as unknown[], collectHeld: vi.fn() }))
vi.mock('@arkade-taxi/client/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-taxi/client/wallet')>()),
  heldCoin: (_held: unknown, coins: unknown[]) => coins[0],
  collectHeld: collecting.collectHeld,
}))

// The real watch and triage; only the Taxi's stream is stubbed, and it lists every claim whatever was asked.
vi.mock('../../lib/receiverClaims', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/receiverClaims')>()
  return {
    ...actual,
    walletClaimWatch: (args: Parameters<typeof walletClaimWatch>[0]): ClaimWatch => ({
      ...args,
      clientFor: (url: string) => {
        if (feed.failToStart) throw new Error('no client')
        return {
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
            const stream = { url, open: true }
            feed.streams.push(stream)
            queueMicrotask(() => onSnapshot({ claims: feed.claims, held: feed.held }))
            return () => void (stream.open = false)
          },
          verifyIncomingClaim: async () => ({}),
          purchase: feed.purchase,
        } as never
      },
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
  releaseTxidOf: (r: { releaseTxid?: string }) => r.releaseTxid,
  recordTaxiActivity: () => {},
  recordTaxiRelease: activity.release,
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
  readTaxiInputReservations: async () => collecting.journal,
  reserveTaxiInputs: async () => ({ release: async () => {} }),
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

describe('Taxi claim watch', () => {
  beforeEach(() => {
    localStorage.clear()
    feed.claims = []
    feed.held = undefined
    feed.senderKeys = []
    feed.subscribed = []
    feed.calls = []
    feed.streams = []
    feed.failToStart = false
    feed.purchase.mockReset()
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
  })

  it('offers a claim bound to the Executor renewal contract the wallet showed', async () => {
    feed.claims = [claimFor(RENEWAL)]
    renderClaims({ svcWallet: walletWith(async () => [row('renewal', RENEWAL), row('boarding', BOARDING)]) })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    expect(feed.subscribed.sort()).toEqual([OWN, RENEWAL].sort())
  })

  it('watches every address over one stream per Taxi', async () => {
    renderClaims({ svcWallet: walletWith(async () => [row('renewal', RENEWAL)]) })

    await waitFor(() => expect(feed.subscribed.sort()).toEqual([OWN, RENEWAL].sort()))
    expect(feed.calls).toEqual([[OWN, RENEWAL]])
  })

  it('logs a claim watch that cannot start', async () => {
    feed.failToStart = true
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      renderClaims({ svcWallet: walletWith(async () => []) })
      await waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not watch Taxi claims')))
    } finally {
      logged.mockRestore()
    }
  })

  it('picks up a renewal contract registered after the watch started', async () => {
    let rows: unknown[] = []
    feed.claims = [claimFor(RENEWAL)]
    const view = renderClaims({ svcWallet: walletWith(async () => rows), executorSettledCount: 0 })
    await waitFor(() => expect(feed.subscribed).toEqual([OWN]))
    expect(offered()).toBeEmptyDOMElement()

    rows = [row('renewal', RENEWAL)]
    view.rerenderWith({ executorSettledCount: 1 })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
  })

  it('watches the renewal contract the session shows even when it belongs to a rotated key', async () => {
    feed.claims = [claimFor(ROTATED)]
    const rotated = { ...row('renewal', ROTATED), metadata: { signingDescriptor: "tr([00000000/86'/1'/0']xpub/0/1)" } }
    renderClaims({ svcWallet: { ...walletWith(async () => [rotated]), getAddress: async () => ROTATED } })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    expect(feed.subscribed).toEqual([ROTATED])
  })

  it('adds the renewal contract the wallet answers once the Executor registers it', async () => {
    feed.claims = [claimFor(RENEWAL)]
    const getAddress = vi.fn(async () => OWN)
    const view = renderClaims({ svcWallet: { ...walletWith(async () => []), getAddress }, executorSettledCount: 0 })
    await waitFor(() => expect(feed.subscribed).toEqual([OWN]))

    getAddress.mockResolvedValue(RENEWAL)
    view.rerenderWith({ executorSettledCount: 1 })
    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    expect(feed.subscribed.sort()).toEqual([OWN, RENEWAL].sort())
  })

  it('keeps watching its own address when the contract repository cannot be read', async () => {
    feed.claims = [claimFor(OWN)]
    const svcWallet = {
      ...walletWith(async () => []),
      getContractManager: async () => Promise.reject(new Error('contract repository unavailable')),
    }
    renderClaims({ svcWallet })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    expect(feed.subscribed).toEqual([OWN])
  })

  it('watches the renewal contracts of its own key in any wallet mode, never those of a rotated key', async () => {
    feed.claims = [claimFor(RENEWAL), claimFor(ROTATED, 't2')]
    const rotated = { ...row('renewal', ROTATED), metadata: { signingDescriptor: "tr([00000000/86'/1'/0']xpub/0/1)" } }
    renderClaims({ svcWallet: walletWith(async () => [row('renewal', RENEWAL), rotated]) }, { walletMode: 'hd' })

    await waitFor(() => expect(offered()).toHaveTextContent(claimKey(TAXI, 't1')))
    await act(async () => {})
    expect(offered()).not.toHaveTextContent(claimKey(TAXI, 't2'))
    expect(feed.subscribed.sort()).toEqual([OWN, RENEWAL].sort())
  })

  it('leaves a claim refused for a batch-registered coin unspent and claimable again', async () => {
    feed.claims = [claimFor(OWN)]
    feed.purchase
      .mockRejectedValueOnce(new CovenantSpendBusyError([`${'22'.repeat(32)}:0`], new Error('VTXO_ALREADY_REGISTERED')))
      .mockResolvedValueOnce('33'.repeat(32))
    renderClaims({ svcWallet: walletWith(async () => []) })
    await waitFor(() => expect(claimButton()).toBeEnabled())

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
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('follows open transfers over the stream and polls only when the page shows again', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval')
    try {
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
    } finally {
      intervals.mockRestore()
    }
  })

  it('watches what a Taxi holds for this wallet as a sender, and records the release that paid it out', async () => {
    feed.claims = []
    feed.senderKeys = []
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
    const released = {
      transferId: 't9',
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'released',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: false,
      expiresAt: 2_000_000_000,
      releaseTxid: 'ee'.repeat(32),
      updatedAt: 2,
    }
    feed.held = [released, { ...released, transferId: 't8', ownerKey: '08'.repeat(32) }]
    renderClaims({
      svcWallet: {
        ...walletWith(async () => []),
        identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
      },
    })

    await waitFor(() =>
      expect(activity.release).toHaveBeenCalledWith(
        mockOperatorContextValue.operatorInfo.network,
        TAXI,
        released,
        released.releaseTxid,
      ),
    )
    expect(activity.release).toHaveBeenCalledTimes(1)
    expect(feed.senderKeys).toEqual([['07'.repeat(32)]])
  })

  it('collects a free entry a Taxi holds for this wallet by itself, and records its release', async () => {
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
    const coin = { txid: '33'.repeat(32), vout: 0, value: 1_000 }
    const entry = {
      transferId: 't9',
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'held',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: true,
      expiresAt: 2_000_000_000,
      updatedAt: 1,
    }
    collecting.coins = [coin]
    collecting.collectHeld.mockResolvedValue('ee'.repeat(32))
    feed.held = [entry]
    Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
    try {
      renderClaims({
        svcWallet: {
          ...walletWith(async () => []),
          identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
        },
      })

      await waitFor(() =>
        expect(activity.release).toHaveBeenCalledWith(
          mockOperatorContextValue.operatorInfo.network,
          TAXI,
          entry,
          'ee'.repeat(32),
        ),
      )
      expect(collecting.collectHeld).toHaveBeenCalledOnce()
      expect(collecting.collectHeld).toHaveBeenCalledWith(expect.objectContaining({ held: entry, coin }))
    } finally {
      delete (navigator as { locks?: unknown }).locks
      collecting.coins = []
      collecting.collectHeld.mockReset()
    }
  })

  const PAYEE = 'https://payee.test'
  const sentThrough = (url: string, transferId = 't7') => ({
    role: 'sender',
    network: mockOperatorContextValue.operatorInfo.network,
    taxiUrl: url,
    transferId,
    units: '100',
    state: 'recovered',
    createdAt: 1,
    updatedAt: 1,
  })
  const asSender = {
    ...walletWith(async () => []),
    identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
  }
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

  it('watches a Taxi it paid through for what it holds for this wallet alone, never for claims', async () => {
    const network = mockOperatorContextValue.operatorInfo.network
    activity.records = [
      sentThrough(PAYEE),
      { ...sentThrough('https://released.test', 't6'), releaseTxid: 'dd'.repeat(32) },
      { ...sentThrough('https://claimed.test'), state: 'recycled' },
      { ...sentThrough('https://for-receiver.test'), returnsTo: 'receiver' },
    ]
    const entry = {
      transferId: 't7',
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'released',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: false,
      expiresAt: 2_000_000_000,
      releaseTxid: 'ee'.repeat(32),
      updatedAt: 2,
    }
    Object.assign(feed, { claims: [claimFor(OWN)], held: [entry, { ...entry, transferId: 'invented' }] })
    Object.assign(feed, { urls: [], calls: [], senderKeys: [] })
    try {
      renderClaims({ svcWallet: asSender })

      await waitFor(() => expect(activity.release).toHaveBeenCalledWith(network, PAYEE, entry, entry.releaseTxid))
      await settle()
      expect(activity.release).toHaveBeenCalledTimes(1)
      expect(feed.urls).toEqual([PAYEE])
      expect(feed.calls).toEqual([[]])
      expect(feed.senderKeys).toEqual([['07'.repeat(32)]])
      expect(offered().textContent).toBe('')
    } finally {
      activity.records = []
    }
  })

  it('takes only free entries from a Taxi a payee named, so none puts a fare behind a tap', async () => {
    activity.records = [sentThrough(PAYEE), sentThrough(PAYEE, 't5'), sentThrough(PAYEE, 't4')]
    const entry = {
      transferId: 't7',
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'held',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: true,
      expiresAt: 2_000_000_000,
      updatedAt: 1,
    }
    const asset = { assetId: 'aa'.repeat(34), owedUnits: '0', fareUnits: '5' }
    const charging = [
      { ...entry, transferId: 't5', fareSats: '5' },
      { ...entry, transferId: 't4', asset },
    ]
    collecting.coins = [{ txid: '33'.repeat(32), vout: 0, value: 1_000 }]
    collecting.collectHeld.mockResolvedValue('ee'.repeat(32))
    Object.assign(feed, { claims: [], held: [entry, ...charging], urls: [], calls: [], senderKeys: [] })
    Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
    try {
      renderClaims({ svcWallet: asSender })

      await waitFor(() => expect(collecting.collectHeld).toHaveBeenCalledOnce())
      await settle()
      expect(collecting.collectHeld).toHaveBeenCalledWith(expect.objectContaining({ held: entry }))
      expect(screen.getByTestId('held').textContent).toBe(claimKey(PAYEE, 't7'))
    } finally {
      delete (navigator as { locks?: unknown }).locks
      activity.records = []
      collecting.coins = []
      collecting.collectHeld.mockReset()
    }
  })

  it('leaves a remembered Taxi it paid through to the claim watch, which already asks for this wallet as a sender', async () => {
    rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
    activity.records = [sentThrough(TAXI)]
    Object.assign(feed, { claims: [], held: undefined, urls: [], calls: [], senderKeys: [] })
    try {
      renderClaims({ svcWallet: asSender })

      await waitFor(() => expect(feed.urls).toEqual([TAXI]))
      await settle()
      expect(feed.urls).toEqual([TAXI])
      expect(feed.calls).toEqual([[OWN]])
    } finally {
      activity.records = []
    }
  })

  it('takes no held entry whose amounts the screens cannot show', async () => {
    const network = mockOperatorContextValue.operatorInfo.network
    rememberReceiverTaxi({ network, url: TAXI, operatorKey: OPERATOR })
    const released = {
      transferId: 't9',
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'released',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: false,
      expiresAt: 2_000_000_000,
      releaseTxid: 'ee'.repeat(32),
      updatedAt: 2,
    }
    feed.held = [
      released,
      { ...released, transferId: 't8', fareSats: '007' },
      { ...released, transferId: 't7', neededSats: '2100000000000001' },
    ]
    Object.assign(feed, { claims: [], urls: [], calls: [], senderKeys: [] })
    Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
    try {
      renderClaims({ svcWallet: asSender })

      await waitFor(() => expect(activity.release).toHaveBeenCalledWith(network, TAXI, released, released.releaseTxid))
      await settle()
      expect(activity.release).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('held').textContent).toBe(claimKey(TAXI, 't9'))
    } finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  describe('with navigator locks', () => {
    const heldEntry = (transferId: string, over: Record<string, unknown> = {}) => ({
      transferId,
      owner: 'sender',
      ownerKey: '07'.repeat(32),
      state: 'held',
      owedSats: '100',
      fareSats: '0',
      neededSats: '500',
      collectable: true,
      expiresAt: 2_000_000_000,
      updatedAt: 1,
      ...over,
    })
    const heldKeys = () => screen.getByTestId('held').textContent?.split('|').filter(Boolean).sort()
    const open = (url: string) => feed.streams.filter((stream) => stream.url === url && stream.open)
    beforeEach(() => {
      Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
      Object.assign(feed, { claims: [], urls: [], calls: [], senderKeys: [] })
    })
    afterEach(() => {
      delete (navigator as { locks?: unknown }).locks
      activity.records = []
      collecting.journal = []
      collecting.collectHeld.mockReset()
      vi.useRealTimers()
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
      const kept = JSON.stringify({ [claimKey(TAXI, 't1')]: 1 })
      localStorage.setItem('taxiCollectKept', kept)
      feed.held = [heldEntry('t1')]
      renderClaims({ svcWallet: asSender }, {}, { network: '' })

      await settle()
      expect(localStorage.getItem('taxiCollectKept')).toBe(kept)
    })

    it('takes no fare in units from an entry in another asset than its record', async () => {
      const wire = (fill: string) => ({ txid: fill.repeat(32), groupIndex: 0 })
      const named = sdkAssetId({ txid: hex.decode('aa'.repeat(32)), groupIndex: 0 })
      rememberReceiverTaxi({ network: mockOperatorContextValue.operatorInfo.network, url: TAXI, operatorKey: OPERATOR })
      activity.records = [
        { ...sentThrough(TAXI, 't1'), assetId: named },
        { ...sentThrough(TAXI, 't2'), assetId: named },
        { ...sentThrough(TAXI, 't3'), assetId: named },
        sentThrough(TAXI, 't5'),
      ]
      const units = (fill: string, fareUnits: string) => ({ asset: { assetId: wire(fill), owedUnits: '0', fareUnits } })
      feed.held = [
        heldEntry('t1', units('bb', '0')),
        heldEntry('t2', units('aa', '5')),
        heldEntry('t3', units('bb', '5')),
        heldEntry('t4', units('bb', '5')),
        heldEntry('t5', units('00', '5')),
      ]
      renderClaims({ svcWallet: asSender })

      await waitFor(() => expect(heldKeys()).toEqual([claimKey(TAXI, 't1'), claimKey(TAXI, 't2')]))
    })

    it('watches a payee Taxi at the URL its send recorded, whatever that URL holds', async () => {
      const spaced = 'https://payee.test/my taxi'
      activity.records = [sentThrough(spaced)]
      feed.held = [heldEntry('t7')]
      renderClaims({ svcWallet: asSender })
      await waitFor(() => expect(feed.urls).toEqual([spaced]))
    })

    it('watches a payee Taxi again for a send it listed before this wallet saw the send recovered', async () => {
      activity.records = [sentThrough(PAYEE), { ...sentThrough(PAYEE, 't8'), state: 'recovering' }]
      feed.held = [heldEntry('t7', { state: 'forfeit', collectable: false }), heldEntry('t8')]
      const view = renderClaims({ svcWallet: asSender })
      await waitFor(() => expect(feed.urls).toContain(PAYEE))
      await settle()
      expect(heldKeys()).toEqual([claimKey(PAYEE, 't7')])

      activity.records = [sentThrough(PAYEE), sentThrough(PAYEE, 't8')]
      view.rerenderWith({})
      await waitFor(() => expect(heldKeys()).toEqual([claimKey(PAYEE, 't7'), claimKey(PAYEE, 't8')]))
    })

    it.each([
      ['forfeit', { state: 'forfeit', collectable: false }],
      ['charging a fare', { fareSats: '5' }],
    ])('stops watching a payee Taxi once every send it lists is %s, and only that Taxi', async (_, over) => {
      const OTHER = 'https://other-payee.test'
      activity.records = [sentThrough(PAYEE), sentThrough(OTHER, 't8')]
      feed.held = [heldEntry('t7', over), heldEntry('t8', { state: 'releasing', collectable: false })]
      renderClaims({ svcWallet: asSender })
      await waitFor(() => expect(feed.urls.sort()).toEqual([OTHER, PAYEE]))
      await settle()

      expect(open(PAYEE)).toEqual([])
      expect(open(OTHER)).toHaveLength(1)
    })
  })
})
