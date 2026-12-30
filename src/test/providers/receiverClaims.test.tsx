import { type ReactNode, useContext } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CovenantSpendBusyError } from '@arkade-taxi/client'
import type {
  ClaimPlan,
  ClaimQueueSnapshot,
  HeldEntry,
  HeldSnapshot,
  HeldView,
  ReceiveSession,
  ReceiveSessionSnapshot,
  RememberedTaxi,
  TaxiActivity,
  VerifiedClaim,
} from '@arkade-taxi/client/wallet'
import { ConfigContext } from '../../providers/config'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { ReceiverClaimsContext, ReceiverClaimsProvider } from '../../providers/receiverClaims'
import { claimKey, offerKey } from '../../lib/receiverClaims'
import { translations } from '../../lib/i18n'
import { mockConfigContextValue, mockOperatorContextValue, mockWalletContextValue } from '../screens/mocks'

const TAXI = 'https://taxi.test'
const REMEMBERED: RememberedTaxi = { network: 'regtest', url: TAXI, operatorKey: '02'.repeat(32) }
const OFFER = {
  taxi: REMEMBERED,
  claim: {
    transferId: 't1',
    receiverAddress: 'tark1receiver',
    state: 'locked',
    claimable: true,
    updatedAt: 1,
    claim: {
      params: { operatorKey: REMEMBERED.operatorKey, dust: '330', paymentSats: '100', topup: '330' },
      outpoint: { txid: '22'.repeat(32), vout: 0 },
    },
  },
} as unknown as VerifiedClaim
const PLAN: ClaimPlan = { kind: 'purchase', receivedSats: 100n }
const ENTRY: HeldEntry = {
  transferId: 't1',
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
const HELD_KEY = claimKey(TAXI, 't1')
const HELD_VIEW: HeldView = { url: TAXI, entry: ENTRY, busy: false, coin: true }
const SNAPSHOT: ReceiveSessionSnapshot = {
  claims: { offers: [], plans: new Map(), errors: new Map(), spent: new Set() } as ClaimQueueSnapshot,
  held: { held: new Map() } as HeldSnapshot,
  records: [] as TaxiActivity[],
  taxis: [],
}

const control = vi.hoisted(() => ({
  receive: vi.fn(),
}))

vi.mock('../../lib/taxi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/taxi')>()
  return { taxiWallet: { ...actual.taxiWallet, receive: control.receive } }
})
vi.mock('../../components/SheetModal', () => ({
  default: ({ isOpen, onClose, children }: { isOpen: boolean; onClose: () => void; children?: ReactNode }) =>
    isOpen ? (
      <div data-testid='sheet-modal'>
        <button onClick={onClose}>close</button>
        {children}
      </div>
    ) : null,
}))
vi.mock('../../screens/Wallet/Receive/ClaimSheet', () => ({
  default: ({
    plan,
    claiming,
    spent,
    error,
    onClaim,
  }: {
    plan?: ClaimPlan
    claiming?: boolean
    spent?: boolean
    error?: string
    onClaim: () => void
  }) => (
    <div
      data-testid='claim-sheet'
      data-plan={plan?.kind ?? ''}
      data-claiming={String(Boolean(claiming))}
      data-spent={String(Boolean(spent))}
    >
      <output data-testid='claim-error'>{error}</output>
      <button disabled={!plan || Boolean(claiming) || Boolean(spent)} onClick={onClaim}>
        Claim
      </button>
    </div>
  ),
}))

let current: ReturnType<typeof makeSession>

const makeSession = () => {
  let state = SNAPSHOT
  const listeners = new Set<() => void>()
  const session = {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    claim: vi.fn<ReceiveSession['claim']>(async () => {}),
    collect: vi.fn<ReceiveSession['collect']>(),
    remember: vi.fn<ReceiveSession['remember']>(() => true),
    setAutomatic: vi.fn<ReceiveSession['setAutomatic']>(),
    setActive: vi.fn<ReceiveSession['setActive']>(),
    wake: vi.fn<ReceiveSession['wake']>(),
    resync: vi.fn<ReceiveSession['resync']>(),
    dispose: vi.fn<ReceiveSession['dispose']>(),
  } satisfies ReceiveSession
  return {
    session,
    set: (next: Partial<ReceiveSessionSnapshot>) => {
      state = { ...state, ...next }
      listeners.forEach((listener) => listener())
    },
  }
}

const setLocks = () => Object.defineProperty(navigator, 'locks', { value: {}, configurable: true })
const offered = () => screen.queryByTestId('claim-sheet')
const claimButton = () => screen.getByRole('button', { name: 'Claim' })

function Probe() {
  const { claimable, held, collect, remember, openClaim, claimsClear } = useContext(ReceiverClaimsContext)
  const firstHeld = held.values().next().value as HeldView | undefined
  return (
    <>
      <output data-testid='claimable'>{[...claimable].join('|')}</output>
      <output data-testid='clear'>{String(claimsClear())}</output>
      <output data-testid='held'>{[...held.keys()].join('|')}</output>
      <button onClick={() => remember(REMEMBERED)}>remember</button>
      <button onClick={() => firstHeld && collect([...held.keys()][0], firstHeld.entry)}>collect</button>
      <button onClick={() => [...claimable][0] && openClaim([...claimable][0])}>open</button>
    </>
  )
}

const renderClaims = (
  wallet: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
  operatorInfo: Record<string, unknown> = {},
) => {
  const operator = {
    ...mockOperatorContextValue,
    operatorInfo: { ...mockOperatorContextValue.operatorInfo, ...operatorInfo },
  }
  const tree = (overrides: Record<string, unknown> = {}, configOverrides: Record<string, unknown> = {}) => (
    <OperatorContext.Provider value={operator as never}>
      <ConfigContext.Provider
        value={
          {
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, ...config, ...configOverrides },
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
              reloadWallet: vi.fn(async () => {}),
              svcWallet: {},
              vtxos: { spendable: [], spent: [] },
              ...wallet,
              ...overrides,
            } as never
          }
        >
          <ReceiverClaimsProvider>
            <Probe />
          </ReceiverClaimsProvider>
        </WalletContext.Provider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>
  )
  const view = render(tree())
  return {
    ...view,
    rerenderWith: (overrides: Record<string, unknown>, configOverrides: Record<string, unknown> = {}) =>
      view.rerender(tree(overrides, configOverrides)),
  }
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  current = makeSession()
  control.receive.mockReset()
  control.receive.mockImplementation(() => current.session)
})

afterEach(() => {
  vi.restoreAllMocks()
  delete (navigator as { locks?: unknown }).locks
})

describe('ReceiverClaimsProvider', () => {
  it('keeps the archive closed while an offer, a claim or a collection is active', async () => {
    renderClaims()
    const clear = screen.getByTestId('clear')
    expect(clear).toHaveTextContent('true')
    act(() => current.set({ claims: { ...SNAPSHOT.claims, offers: [OFFER] } }))
    expect(clear).toHaveTextContent('false')
    act(() => current.set({ claims: { ...SNAPSHOT.claims, busy: offerKey(OFFER) } }))
    expect(clear).toHaveTextContent('false')
    act(() => current.set({ claims: SNAPSHOT.claims, held: { held: new Map([[HELD_KEY, HELD_VIEW]]) } }))
    expect(clear).toHaveTextContent('false')
    act(() => current.set(SNAPSHOT))
    expect(clear).toHaveTextContent('true')
  })

  it('shows the claim sheet when automatic claims are unavailable', async () => {
    current.set({
      claims: { ...SNAPSHOT.claims, offers: [OFFER], plans: new Map([[offerKey(OFFER), PLAN]]) },
    })
    renderClaims()
    await waitFor(() => expect(offered()).toBeInTheDocument())
    expect(control.receive).toHaveBeenCalledOnce()
  })

  it('auto-claims without a sheet, then reopens it when the setting is disabled', async () => {
    setLocks()
    current.set({
      claims: { ...SNAPSHOT.claims, offers: [OFFER], plans: new Map([[offerKey(OFFER), PLAN]]) },
    })
    const view = renderClaims()
    await waitFor(() => expect(current.session.setAutomatic).toHaveBeenCalledWith(true))
    expect(offered()).not.toBeInTheDocument()

    view.rerenderWith({}, { autoClaimFreeTaxi: false })
    await waitFor(() => expect(current.session.setAutomatic).toHaveBeenLastCalledWith(false))
    await waitFor(() => expect(offered()).toBeInTheDocument())
  })

  it('claims manually, translates a busy failure, disables spent offers, and reoffers on focus', async () => {
    current.set({
      claims: { ...SNAPSHOT.claims, offers: [OFFER], plans: new Map([[offerKey(OFFER), PLAN]]) },
    })
    renderClaims()
    await waitFor(() => expect(offered()).toBeInTheDocument())
    expect(claimButton()).toBeEnabled()

    fireEvent.click(claimButton())
    expect(current.session.claim).toHaveBeenCalledExactlyOnceWith(offerKey(OFFER))

    current.set({
      claims: {
        ...SNAPSHOT.claims,
        offers: [OFFER],
        plans: new Map([[offerKey(OFFER), PLAN]]),
        errors: new Map([[offerKey(OFFER), new CovenantSpendBusyError([`${'22'.repeat(32)}:0`], new Error('busy'))]]),
      },
    })
    await waitFor(() =>
      expect(screen.getByTestId('claim-error')).toHaveTextContent(translations.en.transaction.taxiClaimBusy),
    )

    current.set({
      claims: {
        ...SNAPSHOT.claims,
        offers: [OFFER],
        plans: new Map([[offerKey(OFFER), PLAN]]),
        spent: new Set([offerKey(OFFER)]),
      },
    })
    await waitFor(() => expect(claimButton()).toBeDisabled())
    expect(screen.getByTestId('claim-sheet')).toHaveAttribute('data-spent', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    expect(offered()).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    await waitFor(() => expect(offered()).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    const onForeground = (control.receive.mock.calls[0]![0] as Record<string, unknown>).onForeground as () => void
    act(() => onForeground())
    await waitFor(() => expect(offered()).toBeInTheDocument())
  })

  it('keeps the session active flag, executor resync, and vtxo wake in sync with wallet state', async () => {
    const view = renderClaims()
    await waitFor(() => expect(current.session.setActive).toHaveBeenCalledWith(true))
    expect(current.session.resync).not.toHaveBeenCalled()
    expect(current.session.wake).toHaveBeenCalledOnce()

    current.session.setActive.mockClear()
    current.session.wake.mockClear()
    current.session.resync.mockClear()
    view.rerenderWith({ authState: 'locked' })
    await waitFor(() => expect(current.session.setActive).toHaveBeenCalledWith(false))
    expect(offered()).not.toBeInTheDocument()

    view.rerenderWith({ authState: 'authenticated', executorSettledCount: 1 })
    await waitFor(() => expect(current.session.setActive).toHaveBeenCalledWith(true))
    expect(current.session.resync).toHaveBeenCalledOnce()

    view.rerenderWith({ vtxos: { spendable: [{ txid: 'aa'.repeat(32), vout: 1 }], spent: [] } })
    await waitFor(() => expect(current.session.wake).toHaveBeenCalled())
  })

  it('exposes claimable and held keys and forwards collect and remember through the session', async () => {
    current.set({
      claims: { ...SNAPSHOT.claims, offers: [OFFER] },
      held: { held: new Map([[HELD_KEY, HELD_VIEW]]) },
    })
    renderClaims()
    await waitFor(() => expect(screen.getByTestId('claimable')).toHaveTextContent(offerKey(OFFER)))
    expect(screen.getByTestId('held')).toHaveTextContent(HELD_KEY)

    fireEvent.click(screen.getByRole('button', { name: 'collect' }))
    expect(current.session.collect).toHaveBeenCalledWith(HELD_KEY, ENTRY)
    fireEvent.click(screen.getByRole('button', { name: 'remember' }))
    expect(current.session.remember).toHaveBeenCalledWith(REMEMBERED)

    current.session.remember.mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'remember' }))
    expect(localStorage.getItem('receiverTaxis')).toBeNull()
  })

  it('passes trusted operator context and a live wallet-coin reader to the session', async () => {
    const wallet = { getVtxos: vi.fn() }
    const reload = vi.fn(async () => {})
    renderClaims({
      svcWallet: wallet,
      reloadWallet: reload,
      vtxos: { spendable: [{ txid: 'aa'.repeat(32), vout: 0 }], spent: [] },
    })
    await waitFor(() => expect(control.receive).toHaveBeenCalledOnce())
    const args = control.receive.mock.calls[0]![0] as Record<string, unknown>
    expect(args.operatorInfo).toMatchObject(mockOperatorContextValue.operatorInfo)
    expect(args.wallet).toBe(wallet)
    expect(args.active).toBe(true)
    await expect((args.getWalletCoins as () => Promise<unknown[]>)()).resolves.toEqual([
      { txid: 'aa'.repeat(32), vout: 0 },
    ])
    await (args.reload as () => Promise<void>)()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('does not create a session while the operator network is unavailable', async () => {
    const saved = JSON.stringify({ [claimKey(TAXI, 't1')]: 1 })
    localStorage.setItem('taxiCollectKept', saved)
    renderClaims({}, {}, { network: '' })
    await waitFor(() => expect(screen.getByTestId('held').textContent).toBe(''))
    expect(control.receive).not.toHaveBeenCalled()
    expect(localStorage.getItem('taxiCollectKept')).toBe(saved)
  })
})
