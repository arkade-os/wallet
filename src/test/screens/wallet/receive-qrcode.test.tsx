import { useLayoutEffect, useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react'
import { FlowContext, emptyRecvInfo } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockLimitsContextValue,
  mockNavigationContextValue,
  mockSvcWallet,
  mockWalletContextValue,
} from '../mocks'
import { MUTINYNET_DEPIX_ASSET_ID, MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { AssetsContext } from '../../../providers/assets'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { NotificationsContext } from '../../../providers/notifications'
import { BackupContext } from '../../../providers/backup'
import { SwapsContext } from '../../../providers/swaps'
import { ToastProvider } from '../../../components/Toast'
import { LanguageContext, translate } from '../../../providers/language'
import { Currencies, Language, Unit } from '../../../lib/types'
import ReceiveQRCode from '../../../screens/Wallet/Receive/QrCode'
import { CashContext } from '../../../providers/cash'
import fixtures from '../../fixtures.json'

type TaxiAsk = { url: string; receiverAddress: string } | undefined
type TaxiAnswer = (ask: TaxiAsk) => { checking: boolean; taxi?: { payer: string; url: string; operatorKey: string } }
const requestTaxi = vi.hoisted(() => ({ answer: (() => ({ checking: false })) as TaxiAnswer }))
vi.mock('../../../hooks/useRequestTaxi', () => ({ useRequestTaxi: (ask: TaxiAsk) => requestTaxi.answer(ask) }))
const TAXI_URL = 'http://localhost:7070'
const taxiFor =
  (address: string, payer = 'receiver') =>
  (ask: TaxiAsk) =>
    ask?.receiverAddress === address
      ? { checking: false, taxi: { payer, url: ask.url, operatorKey: 'ab'.repeat(32) } }
      : { checking: false }
beforeEach(() => {
  requestTaxi.answer = () => ({ checking: false })
  vi.unstubAllEnvs()
})

// Mock qr module used by QrCode component
vi.mock('qr', () => ({
  default: () => Array.from({ length: 21 }, () => new Uint8Array(21).fill(1)),
}))

// Mock clipboard helper so we can assert it was called with the QR value
const copyToClipboardMock = vi.fn((v) => Promise.resolve(v))
vi.mock('../../../lib/clipboard', () => ({
  copyToClipboard: (v: string) => copyToClipboardMock(v),
}))

// jsdom has no Web Share, which would leave Share disabled whatever the screen's state.
vi.mock('../../../lib/share', () => ({ canBrowserShareData: () => true, shareData: async () => {} }))

// Silence haptics in jsdom (no-op already, but keeps tests deterministic)
vi.mock('../../../lib/haptics', () => ({
  hapticSubtle: vi.fn(),
  hapticTap: vi.fn(),
  hapticLight: vi.fn(),
  setHapticsEnabled: vi.fn(),
}))

// IonModal does not render in jsdom; keep the sheet's open/closed contract.
vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: React.ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))
vi.mock('../../../icons/CheckMark', () => ({ default: () => <span>MARKER-COPIED</span> }))
vi.mock('../../../icons/Copy', () => ({ default: () => <span>MARKER-IDLE</span> }))
// Drive the claim scanner by hand instead of a camera.
declare global {
  // eslint-disable-next-line no-var
  var __cashScan: string | undefined
}
vi.mock('../../../components/Scanner', () => ({
  default: ({ label, onData }: { label: string; onData: (data: string) => void }) => (
    <button aria-label={label} onClick={() => onData(globalThis.__cashScan ?? '')}>
      scan
    </button>
  ),
}))
// Voucher decoding is exercised by its own lib tests; here we only need routing.
vi.mock('../../../lib/arkadeCash', () => ({
  decodeCashInput: (input: string) => ({ toString: () => input.replace(/^web\+arkade:\/\//, '') }),
}))

// Mock URL.createObjectURL
if (!globalThis.URL.createObjectURL) {
  globalThis.URL.createObjectURL = () => 'blob:mock'
}

// Mock navigator.serviceWorker for jsdom
beforeAll(() => {
  if (!navigator.serviceWorker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        ready: Promise.resolve({}),
      },
      writable: true,
    })
  }
})

const backupAndUpdateConfig = vi.fn()
const updateConfig = vi.fn()
const backupConfig = vi.fn(async () => {})

const mockNotificationsContextValue = {
  notifyPaymentReceived: () => {},
  notifyPaymentSent: () => {},
  requestPermission: () => Promise.resolve(),
}

type RenderOverrides = {
  flow?: Partial<typeof mockFlowContextValue>
  wallet?: Partial<
    Omit<typeof mockWalletContextValue, 'isVerifiedAsset'> & {
      isVerifiedAsset: (assetId: string) => boolean
    }
  >
  config?: Partial<typeof mockConfigContextValue>
  fiat?: Partial<typeof mockFiatContextValue>
  limits?: Partial<typeof mockLimitsContextValue>
  language?: Language
  navigation?: Partial<typeof mockNavigationContextValue>
  notifications?: Partial<typeof mockNotificationsContextValue>
  onLayout?: () => void
  cash?: {
    setVoucher: (id: string) => void
    clearVoucher: () => void
    pendingToken: { current?: string }
    voucherId?: string
  }
  navigate?: (page: string) => void
  network?: string
  isRegistered?: (assetId: string) => boolean
}

function LayoutEvent({ run }: { run?: () => void }) {
  useLayoutEffect(() => {
    run?.()
  }, [run])
  return null
}

let receivingAddresses = { offchainAddr: '', boardingAddr: '' }
const receivingWallet = {
  ...mockSvcWallet,
  getAddress: () => Promise.resolve(receivingAddresses.offchainAddr),
  getBoardingAddress: () => Promise.resolve(receivingAddresses.boardingAddr),
}

function buildTree(overrides?: RenderOverrides) {
  const flow = { ...mockFlowContextValue, ...overrides?.flow }
  const wallet = { ...mockWalletContextValue, ...overrides?.wallet }
  if (wallet.svcWallet === mockSvcWallet) {
    receivingAddresses = { offchainAddr: flow.recvInfo.offchainAddr, boardingAddr: flow.recvInfo.boardingAddr }
    wallet.svcWallet = receivingWallet as typeof wallet.svcWallet
  }
  const config = { ...mockConfigContextValue, ...overrides?.config }

  const language = overrides?.language ?? Language.English
  const cash = overrides?.cash ?? { setVoucher: vi.fn(), clearVoucher: vi.fn(), pendingToken: {}, voucherId: '' }
  const navigation = { ...mockNavigationContextValue, navigate: overrides?.navigate ?? vi.fn() }

  return (
    <LanguageContext.Provider
      value={{ language, t: (k: string, p?: Record<string, string | number>) => translate(language, k, p) }}
    >
      <ToastProvider>
        <NavigationContext.Provider value={{ ...navigation, ...overrides?.navigation } as any}>
          <OperatorContext.Provider
            value={
              {
                ...mockOperatorContextValue,
                operatorInfo: {
                  ...mockOperatorContextValue.operatorInfo,
                  network: overrides?.network ?? mockOperatorContextValue.operatorInfo.network,
                },
              } as any
            }
          >
            <ConfigContext.Provider value={{ ...config, updateConfig } as any}>
              <FiatContext.Provider value={{ ...mockFiatContextValue, ...overrides?.fiat } as any}>
                <NotificationsContext.Provider
                  value={{ ...mockNotificationsContextValue, ...overrides?.notifications } as any}
                >
                  <FlowContext.Provider value={flow as any}>
                    <WalletContext.Provider value={wallet as any}>
                      <CashContext.Provider value={cash as never}>
                        <AssetsContext.Provider value={{ isRegistered: overrides?.isRegistered ?? (() => false) }}>
                          <LimitsContext.Provider value={{ ...mockLimitsContextValue, ...overrides?.limits }}>
                            <BackupContext.Provider value={{ backupAndUpdateConfig, backupConfig } as any}>
                              <ReceiveQRCode />
                              <LayoutEvent run={overrides?.onLayout} />
                            </BackupContext.Provider>
                          </LimitsContext.Provider>
                        </AssetsContext.Provider>
                      </CashContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </NotificationsContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      </ToastProvider>
    </LanguageContext.Provider>
  )
}

function renderReceiveQrCode(overrides?: RenderOverrides) {
  return render(buildTree(overrides))
}

// Shared fixture for the tap-to-copy tests: no amount,
// both addresses populated so the screen renders the QR immediately.
const tapFixture = (addrs = { off: 'ark1testaddr', bd: 'bc1testaddr' }): RenderOverrides => ({
  flow: {
    recvInfo: {
      ...mockFlowContextValue.recvInfo,
      satoshis: 0,
      offchainAddr: addrs.off,
      boardingAddr: addrs.bd,
    },
  },
  wallet: { svcWallet: mockSvcWallet as any },
})

// The screen updates recvInfo functionally; replay each update on the fixture to read what it wrote.
const recvWrites = (setRecvInfo: ReturnType<typeof vi.fn>) =>
  setRecvInfo.mock.calls.map(([update]) =>
    typeof update === 'function' ? update(tapFixture().flow!.recvInfo) : update,
  )

describe('Receive QR Code screen', () => {
  beforeEach(() => {
    copyToClipboardMock.mockClear()
    backupAndUpdateConfig.mockClear()
    updateConfig.mockClear()
    backupConfig.mockClear()
  })

  it.each(['VTXO_UPDATE', 'UTXO_UPDATE'])(
    'ignores a foreign wallet raw %s without reporting a payment',
    async (type) => {
      const navigate = vi.fn()
      const setRecvInfo = vi.fn()
      const notifyPaymentReceived = vi.fn()
      const onWalletUpdate = vi.fn(() => () => {})
      const add = vi.mocked(navigator.serviceWorker.addEventListener)
      add.mockClear()
      renderReceiveQrCode({
        ...tapFixture(),
        wallet: { svcWallet: { ...mockSvcWallet, onWalletUpdate } as any },
        flow: { ...tapFixture().flow, setRecvInfo },
        navigation: { navigate },
        notifications: { notifyPaymentReceived },
      })
      const event = {
        data: {
          type,
          broadcast: true,
          walletRequestBinding: { scope: 'b'.repeat(64), network: 'regtest' },
          payload: type === 'VTXO_UPDATE' ? { newVtxos: [{ value: 500 }] } : { coins: [{ value: 500 }] },
        },
      } as MessageEvent
      await act(async () => {
        for (const [name, listener] of add.mock.calls)
          if (name === 'message') (listener as (event: MessageEvent) => void)(event)
      })
      expect(navigate).not.toHaveBeenCalledWith(Pages.ReceiveSuccess)
      expect(recvWrites(setRecvInfo)).not.toContainEqual(expect.objectContaining({ received: true }))
      expect(notifyPaymentReceived).not.toHaveBeenCalled()
      expect(onWalletUpdate).toHaveBeenCalledOnce()
    },
  )

  it.each(['VTXO_UPDATE', 'UTXO_UPDATE'])('reports a legitimate captured-wallet %s', async (type) => {
    let update!: (value: unknown) => void
    const onWalletUpdate = vi.fn((callback: (value: unknown) => void) => {
      update = callback
      return () => {}
    })
    const navigate = vi.fn()
    const setRecvInfo = vi.fn()
    const notifyPaymentReceived = vi.fn()
    renderReceiveQrCode({
      ...tapFixture(),
      wallet: { svcWallet: { ...mockSvcWallet, onWalletUpdate } as any },
      flow: { ...tapFixture().flow, setRecvInfo },
      navigation: { navigate },
      notifications: { notifyPaymentReceived },
    })
    await act(async () =>
      update({ type, payload: type === 'VTXO_UPDATE' ? { newVtxos: [{ value: 500 }] } : { coins: [{ value: 500 }] } }),
    )
    expect(recvWrites(setRecvInfo)).toContainEqual(expect.objectContaining({ received: true, satoshis: 500 }))
    expect(notifyPaymentReceived).toHaveBeenCalledWith(500)
    expect(navigate).toHaveBeenCalledWith(Pages.ReceiveSuccess)
  })

  it('ignores a valid old-wallet update during the next wallet render before listener cleanup', async () => {
    let firstUpdate!: (value: unknown) => void
    let secondUpdate!: (value: unknown) => void
    const stopFirst = vi.fn()
    const stopSecond = vi.fn()
    const first = {
      ...mockSvcWallet,
      onWalletUpdate: (callback: (value: unknown) => void) => {
        firstUpdate = callback
        return stopFirst
      },
    }
    const second = {
      ...mockSvcWallet,
      onWalletUpdate: (callback: (value: unknown) => void) => {
        secondUpdate = callback
        return stopSecond
      },
    }
    const navigate = vi.fn()
    const notifyPaymentReceived = vi.fn()
    const setRecvInfo = vi.fn()
    const view = renderReceiveQrCode({
      ...tapFixture(),
      wallet: { svcWallet: first as any },
      navigation: { navigate },
      notifications: { notifyPaymentReceived },
    })
    const payment = { type: 'VTXO_UPDATE', payload: { newVtxos: [{ value: 500 }] } }
    view.rerender(
      buildTree({
        ...tapFixture({ off: 'ark1walletB', bd: 'bc1walletB' }),
        wallet: { svcWallet: second as any },
        flow: { ...tapFixture().flow, setRecvInfo },
        navigation: { navigate },
        notifications: { notifyPaymentReceived },
        onLayout: () => {
          expect(stopFirst).not.toHaveBeenCalled()
          firstUpdate(payment)
        },
      }),
    )
    expect(navigate).not.toHaveBeenCalledWith(Pages.ReceiveSuccess)
    expect(notifyPaymentReceived).not.toHaveBeenCalled()
    expect(stopFirst).toHaveBeenCalledOnce()
    await act(async () => secondUpdate(payment))
    expect(recvWrites(setRecvInfo)).toContainEqual(expect.objectContaining({ received: true, satoshis: 500 }))
    expect(navigate).toHaveBeenCalledExactlyOnceWith(Pages.ReceiveSuccess)
    view.unmount()
    await act(async () => secondUpdate(payment))
    expect(navigate).toHaveBeenCalledOnce()
    expect(stopSecond).toHaveBeenCalledOnce()
  })

  const expectNoCopyFormatsOrShare = () => {
    expect(screen.queryByRole('button', { name: 'Copy QR code' })).not.toBeInTheDocument()
    expect(screen.queryByTestId(/-address-copy$/)).not.toBeInTheDocument()
    expect(screen.queryByTestId(/-address-share$/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Other formats/ })).not.toBeInTheDocument()
  }

  it('renders no copy button, and disables Share, when no payment method is allowed', async () => {
    renderReceiveQrCode({ ...tapFixture(), limits: { vtxoTxsAllowed: () => false, utxoTxsAllowed: () => false } })

    expect(await screen.findByText('No valid payment methods available for this amount')).toBeInTheDocument()
    expectNoCopyFormatsOrShare()
  })

  it('renders no copy button, and disables Share, while the address error shows, though addresses from an earlier load remain', async () => {
    const fixture = tapFixture()
    const { rerender } = renderReceiveQrCode(fixture)
    await screen.findByRole('button', { name: 'Copy QR code' })

    rerender(buildTree({ ...fixture, flow: { recvInfo: { ...fixture.flow!.recvInfo!, addressError: 'offline' } } }))

    expect(await screen.findByText('Failed to get address: offline')).toBeInTheDocument()
    expectNoCopyFormatsOrShare()
  })

  // Regression for the switched-QR path: new recvInfo addresses re-derive the QR through the BIP21
  // effect, and the second tap must copy the new value, not a stale closure of the first.
  it('tapping the QR after qrCodeValue changes copies the new value', async () => {
    const { rerender } = render(buildTree(tapFixture({ off: 'ark1AAAAAA', bd: 'bc1AAAAAA' })))

    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })
    const first = copyToClipboardMock.mock.calls.at(-1)?.[0]
    expect(first).toContain('ark1AAAAAA')
    expect(first).toContain('bc1AAAAAA')

    await act(async () => {
      rerender(buildTree(tapFixture({ off: 'ark1BBBBBB', bd: 'bc1BBBBBB' })))
    })

    await act(async () => {})
    const updatedQrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(updatedQrButton)
    })
    const second = copyToClipboardMock.mock.calls.at(-1)?.[0]
    expect(second).toContain('ark1BBBBBB')
    expect(second).toContain('bc1BBBBBB')
    expect(second).not.toBe(first)
  })

  it('carries the requested amount in the QR once one is set', async () => {
    renderReceiveQrCode({
      flow: {
        recvInfo: {
          ...mockFlowContextValue.recvInfo,
          satoshis: 50_000,
          offchainAddr: 'ark1testaddr',
          boardingAddr: 'bc1testaddr',
        },
      },
      wallet: { svcWallet: mockSvcWallet as any },
    })

    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })

    const copied = copyToClipboardMock.mock.calls.at(-1)?.[0]
    expect(copied).toContain('amount=')
  })

  // Regression: the BIP21 effect has to re-derive the URI when the amount and
  // the invoice land after mount. Both arrive through setRecvInfo, which
  // touches neither assetAmount nor the addresses, so with only those in the
  // dep array the effect never re-ran and the QR kept the URI built on the
  // first pass — no amount, no lightning= parameter. The tests above pass
  // either way because they pre-seed the amount (and the invoice) before the
  // first render, so the single effect run is already complete.
  const afterMount = (extra: Partial<typeof mockFlowContextValue.recvInfo>): RenderOverrides => ({
    flow: {
      recvInfo: {
        ...mockFlowContextValue.recvInfo,
        satoshis: 50_000,
        offchainAddr: 'ark1testaddr',
        boardingAddr: 'bc1testaddr',
        ...extra,
      },
    },
    wallet: { svcWallet: mockSvcWallet as any },
  })

  it('re-derives the QR with the amount when the amount is set after mount', async () => {
    const { rerender } = renderReceiveQrCode(tapFixture())

    const initial = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(initial)
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).not.toContain('amount=')

    rerender(buildTree(afterMount({})))

    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).toContain('amount=')
  })

  it('re-derives the QR with the invoice when Lightning negotiates after mount', async () => {
    const { rerender } = renderReceiveQrCode(tapFixture())

    const initial = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(initial)
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).not.toContain('lightning=')

    rerender(buildTree(afterMount({ invoice: 'lnbc10u1ptest' })))

    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).toContain('lightning=')
  })

  it('renders no copy button, and disables Share, while the invoice generates', async () => {
    let fail: (reason: Error) => void = () => {}
    const receiveLightning = () => new Promise((_, reject) => (fail = reject))
    const { container } = render(
      <SwapsContext.Provider value={{ receiveLightning, outcomeOf: () => undefined, errorOf: () => undefined } as any}>
        {buildTree(afterMount({}))}
      </SwapsContext.Provider>,
    )

    await waitFor(() => expect(container.querySelector('[data-generating="true"]')).not.toBeNull())
    expect(screen.queryByTestId(/-address-share$/)).not.toBeInTheDocument()
    expect(screen.queryByTestId(/-address-copy$/)).not.toBeInTheDocument()

    await act(async () => fail(new Error('no solver')))
    expect(await screen.findByTestId('bip21-address-copy')).toBeInTheDocument()
    expect(screen.getByTestId('bip21-address-share')).toBeEnabled()
  })

  describe('other formats', () => {
    const amountFixture = (invoice: string): RenderOverrides => ({
      flow: {
        recvInfo: {
          ...mockFlowContextValue.recvInfo,
          satoshis: 50_000,
          offchainAddr: 'ark1testaddr',
          boardingAddr: 'bc1testaddr',
          invoice,
        },
      },
      wallet: { svcWallet: mockSvcWallet as any },
    })
    const tap = async (element: HTMLElement) => {
      copyToClipboardMock.mockClear()
      await act(async () => {
        fireEvent.click(element)
      })
      return copyToClipboardMock.mock.calls.at(-1)?.[0]
    }
    const clickQr = async () => tap(await screen.findByRole('button', { name: 'Copy QR code' }))
    const copyFrom = async (testId: string) => tap(await screen.findByTestId(testId))
    const openFormats = async () => fireEvent.click(await screen.findByRole('button', { name: /^Other formats/ }))
    const pickFormat = async (name: RegExp) => {
      await openFormats()
      fireEvent.click(screen.getByRole('radio', { name }))
    }
    const activeFormat = () => screen.getByRole('radio', { checked: true })

    it('defaults to the unified URI when a Lightning invoice exists', async () => {
      renderReceiveQrCode(amountFixture('lnbc10u1ptest'))

      await screen.findByTestId('bip21-address-copy')
      const copied = await clickQr()
      expect(copied).toContain('bitcoin:')
      expect(copied).toContain('lnbc10u1ptest')
    })

    it("names the Lightning invoice's minutes left in its row", async () => {
      // The fixture invoice was issued at 1734606755 with a 12 h expiry; ten minutes in, 710 remain.
      const now = vi.spyOn(Date, 'now').mockReturnValue((1734606755 + 600) * 1000)
      try {
        renderReceiveQrCode(amountFixture(fixtures.lib.bolt11.invoice))
        await openFormats()
        expect(screen.getByRole('radio', { name: /^Lightning invoice/ })).toHaveAccessibleName(/expires in 710 min/)
      } finally {
        now.mockRestore()
      }
    })

    it('makes Any wallet the active radio on every mount, remembering no pick', async () => {
      const { unmount } = renderReceiveQrCode(tapFixture())

      await openFormats()
      expect(screen.getByRole('radiogroup', { name: 'Other formats' })).toContainElement(activeFormat())
      expect(activeFormat()).toHaveAccessibleName(/^Any wallet/)
      expect(within(activeFormat()).getByText('Default')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('radio', { name: /^Arkade address/ }))
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
      await openFormats()
      expect(activeFormat()).toHaveAccessibleName(/^Arkade address/)

      unmount()
      renderReceiveQrCode(tapFixture())
      await openFormats()
      expect(activeFormat()).toHaveAccessibleName(/^Any wallet/)
      expect(updateConfig).not.toHaveBeenCalled()
      expect(backupConfig).not.toHaveBeenCalled()
      expect(backupAndUpdateConfig).not.toHaveBeenCalled()
    })

    it.each([
      ['bare with no amount', tapFixture(), 'ark1testaddr', 'bc1testaddr'],
      [
        'as a bitcoin: link once an amount is set',
        amountFixture(''),
        'bitcoin:?ark=ark1testaddr&amount=0.0005',
        'bitcoin:bc1testaddr?amount=0.0005',
      ],
    ])('puts the picked Arkade, then Bitcoin, address in the QR and its copy %s', async (_, fixture, ark, btc) => {
      renderReceiveQrCode(fixture)

      await pickFormat(/^Arkade address/)
      expect(await clickQr()).toBe(ark)
      expect(await copyFrom('ark-address-copy')).toBe(ark)

      await pickFormat(/^Bitcoin address/)
      expect(await clickQr()).toBe(btc)
      expect(await copyFrom('btc-address-copy')).toBe(btc)
    })

    it('puts the raw invoice in the QR and its copy once Lightning invoice is picked', async () => {
      renderReceiveQrCode(amountFixture('lnbc10u1ptest'))

      await pickFormat(/^Lightning invoice/)
      expect(await clickQr()).toBe('lnbc10u1ptest')
      expect(await copyFrom('invoice-address-copy')).toBe('lnbc10u1ptest')
    })

    it('offers no Lightning invoice row before the corridor minimum is met', async () => {
      renderReceiveQrCode(amountFixture(''))

      await openFormats()
      expect(screen.getAllByRole('radio')).toHaveLength(3)
      expect(screen.queryByRole('radio', { name: /^Lightning/ })).not.toBeInTheDocument()
    })

    it('moves focus among the format radios with the arrow keys, without picking', async () => {
      renderReceiveQrCode(tapFixture())
      await openFormats()
      const radios = within(screen.getByRole('radiogroup', { name: 'Other formats' })).getAllByRole('radio')
      const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })

      expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1])
      act(() => radios[0].focus())
      press('ArrowDown')
      expect(radios[1]).toHaveFocus()
      press('ArrowUp')
      press('ArrowUp')
      expect(radios[2]).toHaveFocus()
      press('Home')
      expect(radios[0]).toHaveFocus()
      press('End')
      expect(radios[2]).toHaveFocus()
      expect(activeFormat()).toBe(radios[0])
    })

    it.each([
      [
        'Spanish',
        Language.Spanish,
        'Otros formatos',
        ['Cualquier billetera', 'Factura Lightning', 'Dirección Arkade', 'Dirección Bitcoin'],
      ],
      [
        'Portuguese',
        Language.Portuguese,
        'Outros formatos',
        ['Qualquer carteira', 'Fatura Lightning', 'Endereço Arkade', 'Endereço Bitcoin'],
      ],
    ])('translates the formats like the rest of the screen to %s', async (_, language, card, rows) => {
      renderReceiveQrCode({ ...amountFixture('lnbc10u1ptest'), language })

      fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${card}`) }))
      const group = screen.getByRole('radiogroup', { name: card })
      for (const row of rows) {
        expect(within(group).getByRole('radio', { name: new RegExp(`^${row}`) })).toBeInTheDocument()
      }
    })

    it('keeps Lightning invoice picked when a different invoice arrives', async () => {
      const { rerender } = renderReceiveQrCode(amountFixture('lnbcOLD'))
      await pickFormat(/^Lightning invoice/)
      expect(await clickQr()).toBe('lnbcOLD')

      rerender(buildTree(amountFixture('lnbcNEW')))

      expect(await clickQr()).toBe('lnbcNEW')
      await openFormats()
      expect(activeFormat()).toHaveAccessibleName(/^Lightning invoice/)
    })

    it('falls back to Any wallet when the picked Lightning invoice goes', async () => {
      const { rerender } = renderReceiveQrCode(amountFixture('lnbc10u1ptest'))
      await pickFormat(/^Lightning invoice/)
      expect(await clickQr()).toBe('lnbc10u1ptest')

      rerender(buildTree(amountFixture('')))

      await waitFor(() => expect(screen.queryByTestId('invoice-address-copy')).not.toBeInTheDocument())
      expect(await clickQr()).toMatch(/^bitcoin:/)
      await openFormats()
      expect(activeFormat()).toHaveAccessibleName(/^Any wallet/)
      expect(screen.queryByRole('radio', { name: /^Lightning/ })).not.toBeInTheDocument()
    })

    it.each([Unit.BTC, Unit.SATS])('shows the requested amount in sats, as typed, with the %s unit', async (unit) => {
      renderReceiveQrCode({
        ...amountFixture('lnbc10u1ptest'),
        config: { useFiat: false, config: { ...mockConfigContextValue.config, unit } },
      })

      expect(await screen.findByTestId('receive-amount')).toHaveTextContent('50,000 sats')
    })

    it('keeps assetid= in the asset QR and its copy, offering no other formats', async () => {
      const assetId = 'ab'.repeat(32)
      renderReceiveQrCode({
        flow: { recvInfo: { ...tapFixture().flow!.recvInfo!, assetId } },
        wallet: {
          svcWallet: mockSvcWallet as any,
          assetMetadataCache: new Map([[assetId, { metadata: { decimals: 2, ticker: 'TKN' } }]]) as any,
        },
      })

      expect(await clickQr()).toContain(`assetid=${assetId}`)
      expect(await copyFrom('bip21-address-copy')).toContain(`assetid=${assetId}`)
      expect(screen.getAllByTestId(/-address-copy$/)).toHaveLength(1)
      expect(screen.queryByRole('button', { name: /^Other formats/ })).not.toBeInTheDocument()
    })
  })
})

describe('Receive QR Code screen — amount sheet denomination', () => {
  // `rate` sats per dollar; 0 means no rate, so no conversion.
  const sheetOptions = (
    unit: Unit,
    setRecvInfo: (info: { satoshis: number }) => void,
    rate = 1000,
  ): RenderOverrides => ({
    ...tapFixture(),
    flow: { ...tapFixture().flow, setRecvInfo } as any,
    config: {
      ...mockConfigContextValue,
      useFiat: true,
      config: { ...mockConfigContextValue.config, currency: Currencies.USD, unit },
    },
    fiat: {
      toFiat: (sats?: number) => (rate ? (sats ?? 0) / rate : 0),
      fromFiat: (fiat?: number) => Math.floor((fiat ?? 0) * rate),
    },
  })
  const sheetFixture = (...args: Parameters<typeof sheetOptions>) => buildTree(sheetOptions(...args))
  const sheetInput = () => document.querySelector('input[name="receive-amount-sheet"]') as HTMLInputElement
  const openSheet = async () => fireEvent.click(await screen.findByRole('button', { name: 'Add amount' }))
  const setAmount = (value: string) => {
    fireEvent.change(sheetInput(), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: 'Set amount' }))
  }

  it.each([
    [Unit.BTC, '0.0002', 20_000],
    [Unit.SATS, '1234', 1234],
  ])('reads the amount in %s once the sheet is switched from fiat', async (unit, typed, sats) => {
    const setRecvInfo = vi.fn()
    render(sheetFixture(unit, setRecvInfo))
    await openSheet()

    fireEvent.click(screen.getByTestId('input-amount-switch'))
    setAmount(typed)

    expect(setRecvInfo).toHaveBeenLastCalledWith(expect.objectContaining({ satoshis: sats }))
  })

  it('re-expresses the typed amount when switched, and reads fiat again after switching back', async () => {
    const setRecvInfo = vi.fn()
    render(sheetFixture(Unit.BTC, setRecvInfo))
    await openSheet()

    fireEvent.click(screen.getByTestId('input-amount-switch'))
    fireEvent.change(sheetInput(), { target: { value: '0.0002' } })
    fireEvent.click(screen.getByTestId('input-amount-switch'))
    expect(sheetInput()).toHaveValue(20)
    setAmount('5')

    expect(setRecvInfo).toHaveBeenLastCalledWith(expect.objectContaining({ satoshis: 5000 }))
  })

  it('keeps the typed amount exact across a round trip of switches', async () => {
    const setRecvInfo = vi.fn()
    render(sheetFixture(Unit.BTC, setRecvInfo, 110.99))
    await openSheet()

    fireEvent.change(sheetInput(), { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('input-amount-switch'))
    fireEvent.click(screen.getByTestId('input-amount-switch'))
    expect(sheetInput()).toHaveValue(4.99)
    fireEvent.click(screen.getByRole('button', { name: 'Set amount' }))

    expect(setRecvInfo).toHaveBeenLastCalledWith(expect.objectContaining({ satoshis: 554 }))
  })

  it('falls back to the bitcoin unit when the rate goes, and stays there when it returns', async () => {
    const setRecvInfo = vi.fn()
    const { rerender } = render(sheetFixture(Unit.BTC, setRecvInfo))
    await openSheet()
    expect(screen.getByRole('button', { name: `Enter amount in ${Unit.BTC}` })).toBeInTheDocument()

    rerender(sheetFixture(Unit.BTC, setRecvInfo, 0))
    rerender(sheetFixture(Unit.BTC, setRecvInfo))
    expect(await screen.findByRole('button', { name: `Enter amount in ${Currencies.USD}` })).toBeInTheDocument()
    setAmount('0.0002')

    expect(setRecvInfo).toHaveBeenLastCalledWith(expect.objectContaining({ satoshis: 20_000 }))
  })

  it('leaves an asset amount as typed when the rate goes', async () => {
    const assetId = 'ab'.repeat(32)
    const assetTree = (rate: number) =>
      buildTree({
        ...sheetOptions(Unit.BTC, vi.fn(), rate),
        flow: { ...tapFixture().flow, recvInfo: { ...tapFixture().flow!.recvInfo!, assetId } } as any,
        wallet: {
          svcWallet: mockSvcWallet as any,
          assetMetadataCache: new Map([[assetId, { metadata: { decimals: 2, ticker: 'TKN' } }]]) as any,
        },
      })
    const { rerender } = render(assetTree(1000))
    await openSheet()
    fireEvent.change(sheetInput(), { target: { value: '12.5' } })

    rerender(assetTree(0))

    expect(sheetInput()).toHaveValue(12.5)
  })
})

describe('Receive QR Code screen — copy feedback', () => {
  beforeEach(() => {
    copyToClipboardMock.mockClear()
    // mockClear keeps implementations; restore so a forced failure does not leak.
    copyToClipboardMock.mockImplementation((v) => Promise.resolve(v))
  })

  it('offers nothing to copy until addresses arrive, then copies the ready address', async () => {
    let provideAddresses!: (value: { offchainAddr: string; boardingAddr: string }) => void
    const pending = new Promise<{ offchainAddr: string; boardingAddr: string }>((resolve) => {
      provideAddresses = resolve
    })
    const service = {
      ...mockSvcWallet,
      getAddress: () => pending.then((addresses) => addresses.offchainAddr),
      getBoardingAddress: () => pending.then((addresses) => addresses.boardingAddr),
    }
    const setRecvInfo = vi.fn()
    const initial = {
      ...tapFixture({ off: '', bd: '' }),
      wallet: { svcWallet: service as any },
    }
    const view = renderReceiveQrCode({ ...initial, flow: { ...initial.flow, setRecvInfo } })
    expect(screen.queryByRole('button', { name: 'Copy QR code' })).not.toBeInTheDocument()
    expect(screen.queryByTestId(/-address-copy$/)).not.toBeInTheDocument()
    expect(copyToClipboardMock).not.toHaveBeenCalled()

    await act(async () => {
      provideAddresses({ offchainAddr: 'ark1ready', boardingAddr: 'bc1ready' })
    })
    const readyInfo = recvWrites(setRecvInfo).find((info) => info.offchainAddr === 'ark1ready')
    expect(readyInfo).toEqual(expect.objectContaining({ offchainAddr: 'ark1ready', boardingAddr: 'bc1ready' }))
    view.rerender(buildTree({ ...initial, flow: { recvInfo: readyInfo, setRecvInfo } }))
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).toContain('ark1ready')
    await act(async () => {
      fireEvent.click(screen.getByTestId('bip21-address-copy'))
    })
    expect(copyToClipboardMock.mock.calls.at(-1)?.[0]).toContain('ark1ready')
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
  })

  it('reports a refused clipboard write instead of claiming success', async () => {
    copyToClipboardMock.mockResolvedValue(false)
    renderReceiveQrCode(tapFixture())

    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })

    expect(await screen.findByText('Failed to copy')).toBeInTheDocument()
  })

  const clickQr = async () => {
    const qrButton = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(qrButton)
    })
  }

  it('marks the copy button after a successful copy', async () => {
    renderReceiveQrCode(tapFixture())

    await clickQr()

    expect(copyToClipboardMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('bip21-address-copy')).toHaveTextContent('MARKER-COPIED')
  })

  it('clears the copied mark after a moment', async () => {
    renderReceiveQrCode(tapFixture())

    await clickQr()

    await waitFor(() => expect(screen.getByTestId('bip21-address-copy')).toHaveTextContent('MARKER-IDLE'), {
      timeout: 3000,
    })
  })

  it('leaves the copy button unmarked after a refused copy', async () => {
    copyToClipboardMock.mockResolvedValue(false)
    renderReceiveQrCode(tapFixture())

    await clickQr()

    expect(screen.queryByText('MARKER-COPIED')).not.toBeInTheDocument()
  })

  it('reports a refused copy from the copy button', async () => {
    copyToClipboardMock.mockResolvedValue(false)
    renderReceiveQrCode(tapFixture())

    await act(async () => {})
    const button = await screen.findByTestId('bip21-address-copy')
    await act(async () => {
      fireEvent.click(button)
    })

    expect(await screen.findByText('Failed to copy')).toBeInTheDocument()
    expect(screen.getByTestId('bip21-address-copy')).not.toHaveTextContent('MARKER-COPIED')
  })

  it('copies what the QR shows from the copy button under it', async () => {
    renderReceiveQrCode(tapFixture())

    await clickQr()
    const shown = copyToClipboardMock.mock.calls.at(-1)?.[0]
    await act(async () => {
      fireEvent.click(screen.getByTestId('bip21-address-copy'))
    })

    expect(copyToClipboardMock).toHaveBeenCalledTimes(2)
    expect(copyToClipboardMock).toHaveBeenLastCalledWith(shown)
  })
})

describe('Receive QR Code screen — asset pill', () => {
  const assetId = 'ab'.repeat(32)
  const assetMetadataCache = new Map([[assetId, { metadata: { decimals: 0, ticker: 'TKN', name: 'Token' } }]]) as any
  const prev = {
    ...mockFlowContextValue.recvInfo,
    satoshis: 50_000,
    invoice: 'lnbc1x',
    offchainAddr: 'ark1testaddr',
    boardingAddr: 'bc1testaddr',
  }
  const pickAsset = async (name: RegExp) => {
    fireEvent.click(await screen.findByTestId('receive-asset-pill'))
    fireEvent.click(screen.getByRole('radio', { name }))
  }

  it('stays a label while the wallet holds no assets', async () => {
    renderReceiveQrCode(tapFixture())
    const pill = await screen.findByTestId('receive-asset-pill')
    expect(pill.tagName).toBe('SPAN')
    expect(pill).toHaveTextContent('Bitcoin')
  })

  it('leaves out a held asset it cannot name yet', async () => {
    renderReceiveQrCode({
      ...tapFixture(),
      wallet: { svcWallet: mockSvcWallet as any, assetBalances: [{ assetId, amount: 5 }] as any },
    })
    expect((await screen.findByTestId('receive-asset-pill')).tagName).toBe('SPAN')
  })

  it('switches to a held verified asset, dropping the amount and invoice asked for in bitcoin', async () => {
    const setRecvInfo = vi.fn()
    const fixture = tapFixture()
    renderReceiveQrCode({
      flow: { ...fixture.flow, setRecvInfo },
      wallet: {
        svcWallet: mockSvcWallet as any,
        assetBalances: [{ assetId, amount: 5 }] as any,
        assetMetadataCache,
        isVerifiedAsset: (id: string) => id === assetId,
      },
    })
    await pickAsset(/^Token/)

    expect(setRecvInfo.mock.calls.at(-1)![0](prev)).toEqual({
      ...emptyRecvInfo,
      offchainAddr: 'ark1testaddr',
      boardingAddr: 'bc1testaddr',
      assetId,
    })
  })

  it('re-links the QR when one asset is swapped for another with no amount', async () => {
    const other = 'cd'.repeat(32)
    const cache = new Map([...assetMetadataCache, [other, { metadata: { decimals: 0, ticker: 'OTH', name: 'Other' } }]])
    const flowFor = (id: string) => ({ recvInfo: { ...tapFixture().flow!.recvInfo!, assetId: id } })
    const wallet = { svcWallet: mockSvcWallet as any, assetMetadataCache: cache as any }
    const { rerender } = renderReceiveQrCode({ flow: flowFor(assetId), wallet })
    const qr = async () => {
      copyToClipboardMock.mockClear()
      const button = await screen.findByRole('button', { name: 'Copy QR code' })
      await act(async () => fireEvent.click(button))
      return copyToClipboardMock.mock.calls.at(-1)?.[0]
    }
    expect(await qr()).toContain(`assetid=${assetId}`)

    await act(async () => rerender(buildTree({ flow: flowFor(other), wallet })))
    await waitFor(async () => expect(await qr()).toContain(`assetid=${other}`))
  })

  it('offers a verified account asset before the wallet holds any, once its decimals are known', async () => {
    const verified = new Set([MUTINYNET_USDT_ASSET_ID, MUTINYNET_DEPIX_ASSET_ID])
    const assetMetadataCache = new Map([
      [MUTINYNET_USDT_ASSET_ID, { metadata: { decimals: 8 } }],
      [MUTINYNET_DEPIX_ASSET_ID, { metadata: { decimals: 8 } }],
    ]) as any
    renderReceiveQrCode({
      ...tapFixture(),
      network: 'mutinynet',
      isRegistered: (id) => verified.has(id),
      wallet: {
        svcWallet: mockSvcWallet as any,
        assetMetadataCache,
        isVerifiedAsset: (id: string) => verified.has(id),
      },
    })
    fireEvent.click(await screen.findByTestId('receive-asset-pill'))
    expect(screen.getByRole('radio', { name: /^USD/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^BRL/ })).toBeInTheDocument()
  })

  it('keeps a zero-balance account out of the picker until its decimals arrive', async () => {
    const getAssetDetails = vi.fn().mockResolvedValue({ metadata: { decimals: 8, ticker: 'USDT', name: 'USDT' } })
    renderReceiveQrCode({
      ...tapFixture(),
      network: 'mutinynet',
      isRegistered: (id) => id === MUTINYNET_USDT_ASSET_ID,
      wallet: {
        svcWallet: { ...mockSvcWallet, assetManager: { getAssetDetails } } as any,
        isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
      },
    })
    expect((await screen.findByTestId('receive-asset-pill')).tagName).toBe('SPAN')
    await waitFor(() => expect(getAssetDetails).toHaveBeenCalledWith(MUTINYNET_USDT_ASSET_ID))
  })

  it('lists the asset it was opened for and leaves other unverified holdings out', async () => {
    const other = 'cd'.repeat(32)
    const cache = new Map([
      ...assetMetadataCache,
      [other, { metadata: { decimals: 0, ticker: 'OTH', name: 'Other' } }],
    ]) as any
    renderReceiveQrCode({
      flow: { recvInfo: { ...tapFixture().flow!.recvInfo!, assetId } },
      wallet: {
        svcWallet: mockSvcWallet as any,
        assetBalances: [
          { assetId, amount: 1 },
          { assetId: other, amount: 5 },
        ] as any,
        assetMetadataCache: cache,
        isVerifiedAsset: () => false,
      },
    })
    fireEvent.click(await screen.findByTestId('receive-asset-pill'))
    expect(screen.getByRole('radio', { name: /^Token/ })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Bitcoin/ })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: /^Other/ })).not.toBeInTheDocument()
  })

  it('lists the asset it was opened for even with no balance, and switches back to Bitcoin', async () => {
    const setRecvInfo = vi.fn()
    renderReceiveQrCode({
      flow: { recvInfo: { ...tapFixture().flow!.recvInfo!, assetId }, setRecvInfo },
      wallet: { svcWallet: mockSvcWallet as any, assetMetadataCache },
    })
    fireEvent.click(await screen.findByTestId('receive-asset-pill'))
    expect(screen.getByRole('radio', { name: /^Token/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('radio', { name: /^Bitcoin/ }))

    expect(setRecvInfo.mock.calls.at(-1)![0]({ ...prev, assetId })).toEqual({
      ...emptyRecvInfo,
      offchainAddr: 'ark1testaddr',
      boardingAddr: 'bc1testaddr',
    })
  })
})

// The addresses are read from the wallet on every mount, and the Executor registration decides which ones.
describe('Receive QR Code screen — Executor addresses', () => {
  type Settlement = { status: 'success' | 'failure' | 'no-executor' }
  const OWN = 'ark1ownaddr'
  const TWIN = 'ark1twincontract'
  const OWN_BOARDING = 'bc1ownboarding'
  const DELEGATED = 'bc1delegatedboarding'

  type Recv = typeof mockFlowContextValue.recvInfo
  let setFlow: (update: (prev: Recv) => Recv) => void
  function Harness({ wallet }: { wallet: Partial<typeof mockWalletContextValue> }) {
    const [recvInfo, setRecvInfo] = useState<Recv>(mockFlowContextValue.recvInfo)
    setFlow = setRecvInfo
    return buildTree({ flow: { recvInfo, setRecvInfo } as any, wallet })
  }
  const walletOf = (boarding: () => Promise<string>) =>
    ({
      ...mockSvcWallet,
      getAddress: async () => TWIN,
      getBoardingAddress: boarding,
    }) as any
  const copied = async () => {
    const button = await screen.findByRole('button', { name: 'Copy QR code' })
    await act(async () => {
      fireEvent.click(button)
    })
    return copyToClipboardMock.mock.calls.at(-1)?.[0] as string
  }

  beforeEach(() => copyToClipboardMock.mockClear())

  it('shows getAddress(), the renewal contract once registered, and not the wallet own address', async () => {
    const svcWallet = walletOf(async () => DELEGATED)
    const executorSettled = async (): Promise<Settlement> => ({ status: 'success' })
    render(<Harness wallet={{ svcWallet, executorSettled } as any} />)

    await screen.findByRole('button', { name: 'Copy QR code' })
    const uri = await copied()
    expect(uri).toContain(TWIN)
    expect(uri).toContain(DELEGATED)
    expect(uri).not.toContain(OWN)
  })

  it.each<[string, Settlement]>([
    ['the registration failed', { status: 'failure' }],
    ['there is no Executor', { status: 'no-executor' }],
  ])('shows what getAddress() answers when %s', async (_name, settlement) => {
    const svcWallet = walletOf(async () => OWN_BOARDING)
    render(<Harness wallet={{ svcWallet, executorSettled: async () => settlement } as any} />)

    const uri = await copied()
    expect(uri).toContain(TWIN)
    expect(uri).not.toContain(OWN)
    expect(uri).toContain(OWN_BOARDING)
  })

  it('reads the boarding address only once the registration has settled', async () => {
    // the SDK answers with the wallet's own address until the watch is registered
    let registered = false
    let settle!: (s: Settlement) => void
    const gate = new Promise<Settlement>((r) => (settle = r))
    const svcWallet = walletOf(async () => (registered ? DELEGATED : OWN_BOARDING))
    render(<Harness wallet={{ svcWallet, executorSettled: () => gate } as any} />)

    expect(screen.queryByRole('button', { name: 'Copy QR code' })).not.toBeInTheDocument()
    registered = true
    await act(async () => settle({ status: 'success' }))

    const uri = await copied()
    expect(uri).toContain(DELEGATED)
    expect(uri).not.toContain(OWN_BOARDING)
  })

  it('reads again when a registration settles after the screen gave up waiting', async () => {
    let registered = false
    const svcWallet = walletOf(async () => (registered ? DELEGATED : OWN_BOARDING))
    const executorSettled = async (): Promise<Settlement> => ({ status: 'failure' })
    const { rerender } = render(<Harness wallet={{ svcWallet, executorSettled, executorSettledCount: 0 } as any} />)
    expect(await copied()).toContain(OWN_BOARDING)

    registered = true
    rerender(<Harness wallet={{ svcWallet, executorSettled, executorSettledCount: 1 } as any} />)

    await waitFor(async () => expect(await copied()).toContain(DELEGATED))
  })

  it('asks the Taxi about the renewal contract it shows', async () => {
    vi.stubEnv('VITE_TAXI_URL', TAXI_URL)
    requestTaxi.answer = taxiFor(TWIN)
    const svcWallet = walletOf(async () => DELEGATED)
    const executorSettled = async (): Promise<Settlement> => ({ status: 'success' })
    render(<Harness wallet={{ svcWallet, executorSettled } as any} />)

    const uri = await copied()
    expect(uri).toContain(`ark=${TWIN}`)
    expect(uri).toContain('&taxi=receiver&taxiurl=http%3A%2F%2Flocalhost%3A7070')
    expect(uri).not.toContain(OWN)
  })

  it('drops the Taxi answered for the own address once the QR moves to the renewal contract', async () => {
    vi.stubEnv('VITE_TAXI_URL', TAXI_URL)
    requestTaxi.answer = taxiFor(OWN)
    let registered = false
    const svcWallet = { ...walletOf(async () => DELEGATED), getAddress: async () => (registered ? TWIN : OWN) }
    const failed = async (): Promise<Settlement> => ({ status: 'failure' })
    const { rerender } = render(
      <Harness wallet={{ svcWallet, executorSettled: failed, executorSettledCount: 0 } as any} />,
    )
    expect(await copied()).toContain(`ark=${OWN}`)
    expect(await copied()).toContain('taxi=')

    registered = true
    const success = async (): Promise<Settlement> => ({ status: 'success' })
    rerender(<Harness wallet={{ svcWallet, executorSettled: success, executorSettledCount: 1 } as any} />)

    await waitFor(async () => expect(await copied()).toContain(`ark=${TWIN}`))
    expect(await copied()).not.toContain('taxi=')
  })

  it('keeps an amount entered while the addresses were still being read', async () => {
    let release!: () => void
    const svcWallet = walletOf(() => new Promise<string>((r) => (release = () => r(DELEGATED))))
    render(<Harness wallet={{ svcWallet } as any} />)
    await waitFor(() => expect(release).toBeDefined())

    await act(async () => setFlow((prev) => ({ ...prev, satoshis: 50_000 })))
    await act(async () => release())

    expect(await copied()).toContain('amount=')
  })
})

describe('Receive QR Taxi request', () => {
  const lastCopied = () => copyToClipboardMock.mock.calls.at(-1)?.[0] as string
  beforeEach(() => copyToClipboardMock.mockClear())

  it('names the Taxi only in the Any wallet link, without its operator key', async () => {
    vi.stubEnv('VITE_TAXI_URL', TAXI_URL)
    requestTaxi.answer = taxiFor('ark1testaddr')
    renderReceiveQrCode(tapFixture())
    fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    await waitFor(() => expect(lastCopied()).toContain('&taxi=receiver&taxiurl='))
    expect(lastCopied()).not.toContain('ab'.repeat(32))
    fireEvent.click(await screen.findByRole('button', { name: /^Other formats/ }))
    fireEvent.click(screen.getByRole('radio', { name: /^Arkade address/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    await waitFor(() => expect(lastCopied()).toBe('ark1testaddr'))
  })

  it('holds the QR while the Taxi is checked, then shows it once', async () => {
    vi.stubEnv('VITE_TAXI_URL', TAXI_URL)
    const checking = vi.fn<TaxiAnswer>(() => ({ checking: true }))
    requestTaxi.answer = checking
    const view = renderReceiveQrCode(tapFixture())
    await waitFor(() =>
      expect(checking).toHaveBeenCalledWith(expect.objectContaining({ receiverAddress: 'ark1testaddr' })),
    )
    expect(screen.queryByTestId('receive-qr')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy QR code' })).toBeNull()

    requestTaxi.answer = taxiFor('ark1testaddr')
    view.rerender(buildTree(tapFixture()))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    await waitFor(() => expect(lastCopied()).toContain('&taxi=receiver'))
  })

  it("leaves the Taxi's URL out of an asset request when it is the network's own", async () => {
    const assetId = 'ab'.repeat(32)
    requestTaxi.answer = taxiFor('ark1testaddr', 'sender')
    renderReceiveQrCode({
      ...tapFixture(),
      network: 'mutinynet',
      flow: { recvInfo: { ...tapFixture().flow!.recvInfo!, assetId } },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    await waitFor(() => expect(lastCopied()).toMatch(new RegExp(`assetid=${assetId}&amount=0&taxi=sender$`)))
  })

  it('asks nothing of a Taxi on a network without one', async () => {
    const asked = vi.fn(() => ({ checking: false }))
    requestTaxi.answer = asked
    renderReceiveQrCode(tapFixture())
    fireEvent.click(await screen.findByRole('button', { name: 'Copy QR code' }))
    await waitFor(() => expect(lastCopied()).toContain('ark1testaddr'))
    expect(asked).not.toHaveBeenCalledWith(expect.anything())
  })
})
