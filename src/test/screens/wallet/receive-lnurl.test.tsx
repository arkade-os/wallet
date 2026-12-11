import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ArkAddress, SingleKey } from '@arkade-os/sdk'
import { useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { encodeLnurl } from '@arkade-os/lnurl-client/arkade'
import { FlowContext, type RecvInfo } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import { NavigationContext } from '../../../providers/navigation'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { NotificationsContext } from '../../../providers/notifications'
import { SwapsContext } from '../../../providers/swaps'
import { BackupContext } from '../../../providers/backup'
import { ToastProvider } from '../../../components/Toast'
import ReceiveQRCode from '../../../screens/Wallet/Receive/QrCode'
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
import type { Config } from '../../../lib/types'
import {
  BTC_USD,
  DECODABLE_ARK,
  LNURL_BASE,
  LNURL_DESTINATIONS,
  TOKEN_DEPOSITS,
  WALLET_BOARDING_ADDRESS,
  arbitrumUri,
  fakeInvoice,
  fakeLnurlServer,
  holdQuotes,
  namedAddress,
  namelessAddress,
  solanaUri,
} from '../../lib/receive/fakeLnurlServer'

// Every wait here sits behind a receiver load (signing, then fetches), which a full parallel run stretches past 1s.
configure({ asyncUtilTimeout: 3_000 })

// Every value the QR is rendered with, including renders the DOM no longer shows by the time a test looks.
const qrValues = vi.hoisted(() => [] as string[])
vi.mock('../../../components/QrCode', () => ({
  default: ({ value }: { value: string }) => {
    qrValues.push(value)
    return null
  },
}))
// A closed sheet leaves the DOM at once, so the titles it shares with the screen stay unique.
vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))
const copyToClipboard = vi.fn<(value: string) => Promise<void>>(async () => {})
vi.mock('../../../lib/clipboard', () => ({ copyToClipboard: (v: string) => copyToClipboard(v) }))
const share = vi.hoisted(() => ({ can: false, shareData: vi.fn() }))
vi.mock('../../../lib/share', () => ({
  canBrowserShareData: () => share.can,
  shareData: (data: unknown) => share.shareData(data),
}))
const browser = vi.hoisted(() => ({ mobile: false }))
vi.mock('../../../lib/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/browser')>()),
  get isMobileBrowser() {
    return browser.mobile
  },
}))

beforeAll(() => {
  if (!navigator.serviceWorker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { addEventListener: vi.fn(), removeEventListener: vi.fn(), ready: Promise.resolve({}) },
      writable: true,
    })
  }
})

const receiveLightning = vi.fn()
const walletUpdates = new Set<(update: unknown) => void>()
const backupAndUpdateConfig = vi.fn<(config: Config) => void>()
const updateConfig = vi.fn<(config: Config) => void>()
const backupConfig = vi.fn<(config: Config) => Promise<void>>(async () => {})
const svcWallet = {
  ...mockSvcWallet,
  identity: SingleKey.fromHex('03'.repeat(32)),
  getAddress: async () => DECODABLE_ARK,
  getBoardingAddress: async () => WALLET_BOARDING_ADDRESS,
  onWalletUpdate: (callback: (update: unknown) => void) => {
    walletUpdates.add(callback)
    return () => {
      walletUpdates.delete(callback)
    }
  },
}
const atMarket = (sats: number) => (sats * BTC_USD) / 1e8

function ReceiveFlow({ children, satoshis, recv }: { children: ReactNode; satoshis: number; recv: object }) {
  const [recvInfo, setRecvInfo] = useState({
    ...mockFlowContextValue.recvInfo,
    satoshis,
    offchainAddr: DECODABLE_ARK,
    boardingAddr: WALLET_BOARDING_ADDRESS,
    ...recv,
  })
  return (
    <FlowContext.Provider value={{ ...mockFlowContextValue, recvInfo, setRecvInfo } as never}>
      {children}
    </FlowContext.Provider>
  )
}

const receiveTree = (
  satoshis = 0,
  config: Partial<Config> = {},
  setRecvInfo: Dispatch<SetStateAction<RecvInfo>> = vi.fn(),
  recv: object = {},
  statefulFlow = false,
  wallet = svcWallet,
  walletContext: object = {},
) => (
  <ToastProvider>
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <OperatorContext.Provider value={mockOperatorContextValue as never}>
        <ConfigContext.Provider
          value={
            {
              ...mockConfigContextValue,
              updateConfig,
              config: { ...mockConfigContextValue.config, ...config },
            } as never
          }
        >
          <FiatContext.Provider value={{ ...mockFiatContextValue, toFiatAmount: atMarket } as never}>
            <NotificationsContext.Provider value={{ notifyPaymentReceived: () => {} } as never}>
              <FlowContext.Provider
                value={
                  {
                    ...mockFlowContextValue,
                    setRecvInfo,
                    recvInfo: {
                      ...mockFlowContextValue.recvInfo,
                      satoshis,
                      offchainAddr: DECODABLE_ARK,
                      boardingAddr: WALLET_BOARDING_ADDRESS,
                      ...recv,
                    },
                  } as never
                }
              >
                <WalletContext.Provider
                  value={{ ...mockWalletContextValue, svcWallet: wallet, ...walletContext } as never}
                >
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <SwapsContext.Provider
                      value={{ receiveLightning, outcomeOf: () => undefined, errorOf: () => undefined } as never}
                    >
                      <BackupContext.Provider value={{ backupAndUpdateConfig, backupConfig } as never}>
                        {statefulFlow ? (
                          <ReceiveFlow satoshis={satoshis} recv={recv}>
                            <ReceiveQRCode />
                          </ReceiveFlow>
                        ) : (
                          <ReceiveQRCode />
                        )}
                      </BackupContext.Provider>
                    </SwapsContext.Provider>
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </NotificationsContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>
  </ToastProvider>
)
const renderReceive = (
  satoshis = 0,
  config: Partial<Config> = {},
  recv: object = {},
  statefulFlow = false,
  walletContext: object = {},
) => render(receiveTree(satoshis, config, vi.fn(), recv, statefulFlow, svcWallet, walletContext))
// Keeps the amount the screen sets, for flows that clear or change it through the screen's own buttons.
function LiveAmount({ initial, config }: { initial: number; config: Partial<Config> }) {
  const [satoshis, setSatoshis] = useState(initial)
  return receiveTree(satoshis, config, (info) =>
    setSatoshis((typeof info === 'function' ? info({ ...mockFlowContextValue.recvInfo, satoshis }) : info).satoshis),
  )
}
const openFormats = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^Other formats/ }))
  return screen.getByTestId('sheet-modal')
}
// A row's name is its title, then its badge and subtitle.
const pickMethod = async (title: string) => {
  fireEvent.click(await within(await openFormats()).findByRole('radio', { name: new RegExp(`^${title}(?! address)`) }))
}
// A named receiver opens on Unified address, whose line is the address itself.
const addressShown = (address: string) => screen.findByText(address)
const unifiedQr = (name: string) => `bitcoin:?lightning=${name}@lnurl.test`
const copyPart = async (testId: string) => {
  // Found outside act: inside it, the state updates that reveal the row are held back.
  const button = await screen.findByTestId(`${testId}-address-copy`)
  // So a QR copy of the same value cannot pass for this button's.
  copyToClipboard.mockClear()
  await act(async () => fireEvent.click(button))
}

let server: ReturnType<typeof fakeLnurlServer>
const serve = (opts: Parameters<typeof fakeLnurlServer>[0]) => {
  server = fakeLnurlServer(opts)
  vi.stubGlobal('fetch', server.fetch)
}

const copiedQr = async (): Promise<string> => {
  await act(async () => {})
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy QR code' })))
  const value = copyToClipboard.mock.calls.at(-1)![0]
  expect(typeof value).toBe('string')
  return value
}

const qrLightning = async (): Promise<string | null> =>
  new URLSearchParams((await copiedQr()).split('?')[1]).get('lightning')

const callbacks = () =>
  server.fetch.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter((url) => url.pathname.startsWith('/callback/'))

beforeEach(() => {
  receiveLightning.mockReset()
  backupAndUpdateConfig.mockClear()
  updateConfig.mockClear()
  backupConfig.mockClear()
  copyToClipboard.mockClear()
  vi.stubEnv('VITE_LNURL_SERVER', LNURL_BASE)
  vi.stubEnv('VITE_LNURL_DOMAIN', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Receive screen, rail composition', () => {
  it('refreshes cached receive addresses before rebinding the LNURL and preserves its amount', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    let release!: () => void
    const getAddress = vi.spyOn(svcWallet, 'getAddress').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve(DECODABLE_ARK)
        }),
    )
    onTestFinished(() => getAddress.mockRestore())
    renderReceive(20_000, {}, { offchainAddr: LNURL_DESTINATIONS.arkade }, true)

    await waitFor(() => expect(getAddress).toHaveBeenCalledOnce())
    expect(server.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(0)
    await act(async () => release())

    await waitFor(() => expect(server.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(1))
    const [, init] = server.calls('POST', '/lnurl/address/alice/arkade')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({
      arkadeAddress: DECODABLE_ARK,
      boardingAddress: WALLET_BOARDING_ADDRESS,
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy QR code' })).toBeEnabled())
    expect(await qrLightning()).toBe(fakeInvoice(20_000_000))
  })

  it('exposes no previous-wallet payment actions while replacement addresses are loading', async () => {
    share.can = true
    onTestFinished(() => {
      share.can = false
    })
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    const config = { receiveViaTokens: true }
    const { rerender } = renderReceive(20_000, config)
    await pickMethod('Arkade address')
    await screen.findByTestId('ark-address-copy')
    expect(screen.getByRole('button', { name: 'Share' })).toBeEnabled()
    let release!: () => void
    const replacement = {
      ...svcWallet,
      identity: SingleKey.fromHex('04'.repeat(32)),
      getAddress: () => new Promise<string>((resolve) => (release = () => resolve(DECODABLE_ARK))),
    }
    const before = qrValues.length

    rerender(receiveTree(20_000, config, vi.fn(), {}, false, replacement))

    expect(qrValues.slice(before)).toEqual([])
    expect(screen.queryByTestId('ark-address-copy')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
    // the address read starts once the Executor settlement has been awaited
    await waitFor(() => expect(release).toBeTypeOf('function'))
    await act(async () => release())
    expect(await screen.findByTestId('ark-address-copy')).toBeInTheDocument()
  })

  it('negotiates through the swap rail and never calls an lnurl-server when none is configured', async () => {
    vi.stubEnv('VITE_LNURL_SERVER', '')
    serve({ modes: ['self'] })
    receiveLightning.mockResolvedValue({ id: 'swap-id', invoice: 'lnbc10mock' })
    renderReceive(10_000)

    await waitFor(() => expect(receiveLightning).toHaveBeenCalledWith(10_000))
    expect(server.fetch).not.toHaveBeenCalled()
    expect(screen.queryByText(/lightning address/i)).not.toBeInTheDocument()
  })

  it('does not negotiate a swap when an lnurl-server is configured', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive(10_000)

    await waitFor(async () => expect(await qrLightning()).toBe(fakeInvoice(10_000_000)))
    expect(receiveLightning).not.toHaveBeenCalled()
  })

  it('falls back to the swap rail when the configured lnurl-server is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    receiveLightning.mockResolvedValue({ id: 'swap-id', invoice: 'lnbc10mock' })
    renderReceive(10_000)

    await waitFor(() => expect(receiveLightning).toHaveBeenCalledWith(10_000))
    expect(await screen.findByText(/^Lightning address unavailable: /)).toBeInTheDocument()
  })

  it.each([
    { label: 'API-keyed', modes: ['self', 'random', 'session'], requireApiKey: true },
    { label: 'random-only', modes: ['random'] },
    { label: 'admin-only', modes: ['admin'] },
    { label: 'admin and random', modes: ['admin', 'random'] },
  ])('uses a swap invoice when $label onboarding offers no claim control', async ({ modes, requireApiKey }) => {
    serve({ modes, requireApiKey })
    const invoice = fakeInvoice(10_000_000)
    receiveLightning.mockResolvedValue({ id: 'fallback-swap', invoice, payAmount: 10_000 })
    renderReceive(10_000, {}, {}, true)

    await waitFor(() => expect(receiveLightning).toHaveBeenCalledWith(10_000))
    await waitFor(async () => expect(await qrLightning()).toBe(invoice))
    expect(screen.queryByPlaceholderText('Choose a name')).not.toBeInTheDocument()
    expect(server.calls('POST', '/lnurl/address')).toHaveLength(0)
  })

  it('does not negotiate a swap while LNURL discovery is still loading', async () => {
    serve({ modes: ['self'] })
    const inner = server.fetch
    let release!: () => void
    let discoveryRequested = false
    const gate = new Promise<void>((resolve) => (release = resolve))
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === '/lnurl/domain') {
        discoveryRequested = true
        await gate
      }
      return inner(input, init)
    })
    renderReceive(10_000)

    try {
      await waitFor(() => expect(discoveryRequested).toBe(true))
      expect(receiveLightning).not.toHaveBeenCalled()
    } finally {
      await act(async () => release())
    }
    await screen.findByPlaceholderText('Choose a name')
    expect(receiveLightning).not.toHaveBeenCalled()
  })

  it('opens every visit on Unified address, remembering and backing up no picked format', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    const { unmount } = renderReceive()
    await waitFor(async () => expect(await copiedQr()).toBe(unifiedQr('alice')))
    await copyPart('lnaddress')
    expect(copyToClipboard).toHaveBeenLastCalledWith('alice@lnurl.test')
    await pickMethod('Any wallet')
    expect(await qrLightning()).toMatch(/^lnurl1/i)
    const qr = copyToClipboard.mock.calls.at(-1)![0]
    await copyPart('bip21')
    expect(copyToClipboard).toHaveBeenLastCalledWith(qr)
    unmount()

    renderReceive()
    await waitFor(async () => expect(await copiedQr()).toBe(unifiedQr('alice')))
    expect(updateConfig).not.toHaveBeenCalled()
    expect(backupConfig).not.toHaveBeenCalled()
    expect(backupAndUpdateConfig).not.toHaveBeenCalled()
  })

  it('lists Unified address first, checked and marked Default, for a named receiver', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive()

    await screen.findByTestId('lnaddress-address-copy')
    const [first, second] = within(await openFormats()).getAllByRole('radio')
    expect(first).toHaveAccessibleName(/^Unified address/)
    expect(first).toBeChecked()
    expect(within(first).getByText('Default')).toBeInTheDocument()
    expect(second).toHaveAccessibleName(/^Any wallet/)
    expect(within(second).queryByText('Default')).not.toBeInTheDocument()
  })

  it('copies the whole link for a nameless receiver, which has no Lightning address', async () => {
    serve({ modes: ['session'], addresses: [namelessAddress()] })
    renderReceive()

    await waitFor(async () => expect(await qrLightning()).toMatch(/^lnurl1/i))
    const qr = copyToClipboard.mock.calls.at(-1)![0]
    await copyPart('bip21')
    expect(copyToClipboard).toHaveBeenLastCalledWith(qr)
    expect(screen.queryByTestId('lnaddress-address-copy')).not.toBeInTheDocument()
  })

  it('offers a nameless receiver Lightning, which puts its raw LNURL in the QR', async () => {
    serve({ modes: ['session'], addresses: [namelessAddress()] })
    renderReceive()

    await pickMethod('Lightning')

    const qr = await copiedQr()
    expect(qr).toMatch(/^lnurl1/i)
    expect(screen.getByText('Reusable · the payer picks the amount')).toBeInTheDocument()
    await copyPart('lnurl')
    expect(copyToClipboard).toHaveBeenLastCalledWith(qr)
  })

  it('puts the raw invoice in the QR and on the copy for Lightning with an amount', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive(10_000)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy QR code' })).toBeEnabled())

    await pickMethod('Lightning invoice')

    const invoice = fakeInvoice(10_000_000)
    await waitFor(async () => expect(await copiedQr()).toBe(invoice))
    await copyPart('invoice')
    expect(copyToClipboard).toHaveBeenLastCalledWith(invoice)
  })

  it('adds the deposit fee the server quotes to the caption, and keeps the invoice at the amount', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], solverFeeSat: 30 })
    renderReceive(10_000)

    // The screen shows amounts in fiat here, at one euro a sat.
    expect(
      await screen.findByText(
        'Anyone can pay this from a Bitcoin or Lightning wallet. Lightning deposit fee is €30.00',
      ),
    ).toBeInTheDocument()
    expect(await qrLightning()).toBe(fakeInvoice(10_000_000))
  })

  it.each([
    ['named', namedAddress('alice')],
    ['nameless', namelessAddress()],
  ] as const)('pays an amount at the invoice its LNURL issues on the lightning rail, %s', async (_, address) => {
    serve({ modes: ['self', 'session'], addresses: [address] })
    renderReceive(10_000)

    await waitFor(() => expect(callbacks()).toHaveLength(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy QR code' })).toBeEnabled())
    expect(await qrLightning()).toBe(fakeInvoice(10_000_000))
    const qr = copyToClipboard.mock.calls.at(-1)![0]
    await copyPart('bip21')
    expect(copyToClipboard).toHaveBeenLastCalledWith(qr)
    expect(callbacks()[0].searchParams.get('paymentOption')).toBe('lightning')
  })

  it('offers nothing to copy while the invoice for an amount is generating', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    const pending = holdQuotes(server, 'lightning')
    renderReceive(10_000)

    await waitFor(() => expect(pending.held).toHaveLength(1))
    expect(screen.getByLabelText('Copy QR code')).toBeDisabled()
    expect(screen.queryByTestId('bip21-address-copy')).not.toBeInTheDocument()
    pending.release()
    expect(await screen.findByTestId('bip21-address-copy')).toBeEnabled()
  })

  it('asks its LNURL for no further invoice once the payment arrives', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive(10_000, {}, {}, true)
    await waitFor(() => expect(callbacks()).toHaveLength(1))

    const payment = { type: 'VTXO_UPDATE', payload: { newVtxos: [{ value: 9_990 }] } }
    await act(async () => {
      for (const listener of walletUpdates) listener(payment)
      await new Promise((resolve) => setTimeout(resolve, 300))
    })

    expect(callbacks()).toHaveLength(1)
  })

  it("shows its LNURL's invoice, not a swap invoice an earlier visit left in the flow", async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive(10_000, {}, { invoice: 'lnbc10staleswap' })

    await waitFor(() => expect(callbacks()).toHaveLength(1))
    await waitFor(async () => expect(await qrLightning()).toBe(fakeInvoice(10_000_000)))
  })

  it('falls back to Any wallet, and says why, when no invoice comes back', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], invoiceError: 'below the corridor minimum' })
    renderReceive(10_000)

    expect(await screen.findByText(/below the corridor minimum/)).toBeInTheDocument()
    expect(await qrLightning()).toBeNull()
    expect(screen.queryByTestId('invoice-address-copy')).not.toBeInTheDocument()
    expect(screen.getByTestId('bip21-address-copy')).toBeInTheDocument()
    const sheet = await openFormats()
    expect(within(sheet).getByRole('radio', { name: /^Any wallet/ })).toBeChecked()
    expect(within(sheet).queryByRole('radio', { name: /^Lightning/ })).not.toBeInTheDocument()
    fireEvent.click(within(sheet).getByRole('radio', { name: /^Arkade address/ }))
    expect(screen.queryByText(/below the corridor minimum/)).not.toBeInTheDocument()
  })

  it('shows the bare Arkade address with no amount', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive()

    await pickMethod('Arkade address')

    expect(await copiedQr()).toBe(DECODABLE_ARK)
  })
})

describe('Receive screen, lnurl onboarding', () => {
  const controls = {
    self: () => screen.queryByPlaceholderText('Choose a name'),
    random: () => screen.queryByRole('button', { name: 'Pick one for me' }),
    admin: () => screen.queryByText('I have a claim code'),
  }
  const claims = () => server.calls('POST', '/lnurl/address')

  it('registers the wallet LNURL on its own, so the first QR already carries it', async () => {
    serve({ modes: ['self', 'session'] })
    renderReceive()

    expect(await screen.findByRole('button', { name: 'Add a name' })).toBeInTheDocument()
    expect(JSON.parse(claims()[0][1]!.body as string)).toMatchObject({ nameless: true })
    expect(screen.queryByText(/@lnurl\.test/)).not.toBeInTheDocument()
    expect(await qrLightning()).toMatch(/^lnurl1/i)
  })

  it('binds the Executor twin getAddress() answers, the address Receive shows', async () => {
    serve({ modes: ['self', 'session'] })
    const own = ArkAddress.decode(DECODABLE_ARK)
    const twin = new ArkAddress(own.serverPubKey, new Uint8Array(32).fill(5), own.hrp).encode()
    const getAddress = vi.spyOn(svcWallet, 'getAddress').mockResolvedValue(twin)
    onTestFinished(() => getAddress.mockRestore())
    const executorSettled = async () => ({ status: 'success' as const })
    // the screen reads the addresses from the wallet, as it does at runtime
    renderReceive(0, {}, { offchainAddr: '', boardingAddr: '' }, true, { executorSettled })

    await screen.findByRole('button', { name: 'Add a name' })
    await pickMethod('Arkade address')
    expect(await copiedQr()).toBe(twin)
    const binds = server
      .calls('POST', '/lnurl/address/sess1/arkade')
      .map(([, init]) => JSON.parse(init!.body as string))
    expect(binds.length).toBeGreaterThan(0)
    for (const bind of binds) expect(bind.arkadeAddress).toBe(twin)
  })

  it('offers a name, never a claim code, when the server has no nameless mode', async () => {
    serve({ modes: ['self', 'random', 'admin'] })
    renderReceive()

    await screen.findByPlaceholderText('Choose a name')
    expect(controls.random()).not.toBeNull()
    expect(controls.admin()).toBeNull()
    expect(claims()).toHaveLength(0)
  })

  it('never offers a random name when the wallet already holds one beside its nameless LNURL', async () => {
    serve({ modes: ['self', 'random', 'session'], addresses: [namedAddress('alice'), namelessAddress()] })
    renderReceive()

    fireEvent.click(await screen.findByRole('button', { name: 'Add a name' }))
    expect(await screen.findByPlaceholderText('Choose a name')).toBeInTheDocument()
    await waitFor(() => expect(controls.random()).toBeNull())
  })

  it.each([[['admin']], [['random']], [['admin', 'random']]])(
    'leaves naming to Settings when the user cannot choose a name (%j)',
    async (modes) => {
      serve({ modes, addresses: [] })
      renderReceive()

      await waitFor(() => expect(server.calls('GET', '/lnurl/domain')).toHaveLength(1))
      await act(async () => {})
      for (const control of Object.values(controls)) expect(control()).toBeNull()
      expect(claims()).toHaveLength(0)
    },
  )

  it('claims nothing and offers no choice when the server requires an API key', async () => {
    serve({ modes: ['self', 'random', 'session'], requireApiKey: true })
    renderReceive()

    await waitFor(() => expect(server.calls('GET', '/lnurl/domain')).toHaveLength(1))
    await act(async () => {})
    for (const control of Object.values(controls)) expect(control()).toBeNull()
    expect(claims()).toHaveLength(0)
  })

  it('claims a chosen name, shows it as the Unified address, and puts its LNURL in Any wallet', async () => {
    serve({ modes: ['self'] })
    renderReceive()

    fireEvent.change(await screen.findByPlaceholderText('Choose a name'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Claim name' }))

    await waitFor(async () => expect(await copiedQr()).toBe(unifiedQr('alice')))
    expect(await addressShown('alice@lnurl.test')).toBeInTheDocument()
    await pickMethod('Any wallet')
    expect((await qrLightning())?.toLowerCase()).toBe(
      encodeLnurl(`${LNURL_BASE}/.well-known/lnurlp/alice`).toLowerCase(),
    )
  })

  it('claims a server-picked name', async () => {
    serve({ modes: ['self', 'random'] })
    renderReceive()

    fireEvent.click(await screen.findByRole('button', { name: 'Pick one for me' }))

    expect(await addressShown('brave-otter@lnurl.test')).toBeInTheDocument()
  })

  it('shows the name when a nameless claim finds the identity already upgraded', async () => {
    serve({ modes: ['session'], sessionRow: namedAddress('erin', 'LNURL1SESSIONERIN') })
    renderReceive()

    expect(await addressShown('erin@lnurl.test')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a name' })).not.toBeInTheDocument()
  })

  it('says why a claim failed and keeps the choices up', async () => {
    serve({ modes: ['self'], reject: { code: 'taken', error: 'username already taken' } })
    renderReceive()

    fireEvent.change(await screen.findByPlaceholderText('Choose a name'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Claim name' }))

    expect(await screen.findByText('That name is already taken.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Claim name' })).toBeInTheDocument()
  })
})

describe('Receive screen, naming a nameless receiver', () => {
  it('keeps the same LNURL in the QR after adding a name', async () => {
    serve({ modes: ['self', 'session'], addresses: [namelessAddress()] })
    renderReceive()

    fireEvent.click(await screen.findByRole('button', { name: 'Add a name' }))
    const before = await qrLightning()
    expect(before).toMatch(/^lnurl1/i)
    fireEvent.change(screen.getByPlaceholderText('Choose a name'), { target: { value: 'dave' } })
    fireEvent.click(screen.getByRole('button', { name: 'Claim name' }))

    await waitFor(() => expect(server.calls('PATCH', '/lnurl/address/sess1')).toHaveLength(1))
    expect(await addressShown('dave@lnurl.test')).toBeInTheDocument()
    await pickMethod('Any wallet')
    expect(await qrLightning()).toBe(before)
  })

  it('keeps the LNURL in the QR when the naming choices cannot be loaded', async () => {
    serve({ modes: ['self'], addresses: [namelessAddress()], capabilitiesFail: true })
    renderReceive()

    expect(await screen.findByText('domain lookup failed')).toBeInTheDocument()
    expect(await qrLightning()).toMatch(/^lnurl1/i)
    expect(screen.queryByRole('button', { name: 'Add a name' })).not.toBeInTheDocument()
  })

  it.each([[['session']], [['admin', 'random', 'session']]])(
    'offers no "Add a name" when the user cannot choose one (%j)',
    async (modes) => {
      serve({ modes, addresses: [namelessAddress()] })
      renderReceive()

      await waitFor(() => expect(server.calls('GET', '/lnurl/domain')).toHaveLength(1))
      expect(await qrLightning()).toMatch(/^lnurl1/i)
      expect(screen.queryByRole('button', { name: 'Add a name' })).not.toBeInTheDocument()
    },
  )
})

describe('Receive screen, token rails', () => {
  const tokensOn = { receiveViaTokens: true }
  const payRequests = () => server.calls('GET', '/.well-known/lnurlp/alice')
  const tokenQuotes = () => callbacks().filter((url) => url.searchParams.get('paymentOption')?.startsWith('ff-'))
  const pick = async (rail: string) => {
    fireEvent.click(await within(await openFormats()).findByRole('button', { name: new RegExp(`^${rail}`) }))
  }
  // Anchored on a format row, so a sheet not yet filled cannot pass for one without stablecoins.
  const stablecoinRows = async () => {
    const sheet = await openFormats()
    expect(within(sheet).getByRole('radio', { name: /^Any wallet/ })).toBeInTheDocument()
    return within(sheet).queryAllByText(/Stablecoins|USDT/)
  }

  it('renders a USDT (Arbitrum One) method with an EIP-681 value', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, tokensOn)

    await pick('USDT on Arbitrum One')

    expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
    expect(screen.getByText(/^Quote by FixedFloat, valid for \d+:\d\d$/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy USDT (Arbitrum One) deposit address' })).toBeInTheDocument()
    expect(await copiedQr()).toBe(arbitrumUri(20_000_000))
  })

  it('shows an expired quote with no deposit to scan, share or copy until a new one is asked for', async () => {
    share.can = true
    onTestFinished(() => {
      share.can = false
    })
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, tokensOn)
    await pick('USDT on Arbitrum One')
    await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')
    expect(screen.getByRole('button', { name: 'Share' })).toBeEnabled()
    const deposit = TOKEN_DEPOSITS['ff-usdtarbitrum']
    const from = qrValues.length

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    clock.mockRestore()

    expect(screen.getByText('Quote expired')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Get a new quote' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Copy QR code' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(share.shareData).not.toHaveBeenCalled()

    const pending = holdQuotes(server, 'ff-usdtarbitrum')
    fireEvent.click(screen.getByRole('button', { name: 'Get a new quote' }))
    await waitFor(() => expect(pending.held).toHaveLength(1))
    expect(screen.queryByText('Quote expired')).not.toBeInTheDocument()
    expect(screen.getByText('Getting quote…')).toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
    expect(qrValues.slice(from).filter((v) => v.includes(deposit))).toEqual([])

    pending.release()
    expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
    expect(tokenQuotes()).toHaveLength(2)
  })

  it('renders a tron option with the bare address and no deeplink', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, tokensOn)

    await pick('USDT on Tron')

    expect(await screen.findByText('Send exactly 17.156 USDT on Tron')).toBeInTheDocument()
    expect(await copiedQr()).toBe(TOKEN_DEPOSITS['ff-usdttrc'])
  })

  it('copies the deposit address and the exact amount from their rows', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, tokensOn)
    await pick('USDT on Arbitrum One')
    await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')

    await copyPart('token')
    expect(copyToClipboard).toHaveBeenLastCalledWith(TOKEN_DEPOSITS['ff-usdtarbitrum'])
    expect(screen.queryByTestId('ark-address-copy')).not.toBeInTheDocument()
    await copyPart('token-amount')
    expect(copyToClipboard).toHaveBeenLastCalledWith('17.156')
  })

  describe('on a phone', () => {
    beforeEach(() => (browser.mobile = true))
    afterEach(() => (browser.mobile = false))

    it('opens the payment URI in the installed wallet', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      renderReceive(20_000, tokensOn)
      await pick('USDT on Arbitrum One')

      expect(await screen.findByRole('link', { name: 'Open in wallet' })).toHaveAttribute(
        'href',
        arbitrumUri(20_000_000),
      )
    })

    it('asks for an amount on the keypad, then quotes the rail picked without one directly', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      render(<LiveAmount initial={0} config={tokensOn} />)
      await pick('USDT on Arbitrum One')

      expect(await screen.findByText('Set an amount first')).toBeInTheDocument()
      expect(screen.getByText(/Stablecoin payments are quoted for an exact amount/)).toBeInTheDocument()
      expect(screen.getByTestId('keyboard-amount')).toBeInTheDocument()
      for (const key of '2000000') fireEvent.click(screen.getByTestId(`keyboard-${key}`))
      expect(tokenQuotes()).toHaveLength(0)
      fireEvent.click(screen.getByTestId('save-amount'))

      expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
      expect(await copiedQr()).toBe(arbitrumUri(20_000_000))
      expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
      expect(tokenQuotes()).toHaveLength(1)
    })

    it('reopens the formats when the rail picked without an amount rejects the amount entered', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      render(<LiveAmount initial={0} config={tokensOn} />)
      await pick('USDT on Tron')
      await screen.findByTestId('keyboard-amount')
      for (const key of '500000') fireEvent.click(screen.getByTestId(`keyboard-${key}`))
      fireEvent.click(screen.getByTestId('save-amount'))

      const sheet = await screen.findByTestId('sheet-modal')
      expect(await within(sheet).findByRole('button', { name: /^USDT on Arbitrum One/ })).toHaveTextContent(
        'About 4.29 USDT',
      )
      expect(within(sheet).queryByRole('button', { name: /^USDT on Tron/ })).not.toBeInTheDocument()
      expect(tokenQuotes()).toHaveLength(0)
    })

    it('places no quote order when a stablecoin pick made without an amount is cancelled', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      render(<LiveAmount initial={0} config={tokensOn} />)
      await pick('USDT on Arbitrum One')
      await screen.findByTestId('keyboard-amount')
      expect(screen.getByText('Set an amount first')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('header-back-btn'))
      fireEvent.click(await screen.findByRole('button', { name: 'Add amount' }))
      expect(screen.queryByText('Set an amount first')).not.toBeInTheDocument()
      for (const key of '2000000') fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
      fireEvent.click(screen.getByTestId('save-amount'))

      await waitFor(async () => expect(await qrLightning()).toBe(fakeInvoice(20_000_000)))
      expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
      expect(tokenQuotes()).toHaveLength(0)
    })

    it('preserves an amount draft when the token quote expires while the keypad is open', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      renderReceive(20_000, tokensOn)
      await pick('USDT on Arbitrum One')
      await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')

      fireEvent.click(screen.getByRole('button', { name: 'Edit amount' }))
      const keypad = await screen.findByTestId('keyboard-amount')
      const initial = keypad.textContent
      fireEvent.click(screen.getByTestId('keyboard-1'))
      const edited = keypad.textContent
      expect(edited).not.toBe(initial)

      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
      try {
        act(() => document.dispatchEvent(new Event('visibilitychange')))
        expect(screen.getByTestId('keyboard-amount').textContent).toBe(edited)
      } finally {
        clock.mockRestore()
      }
    })

    it('drops a token pick when the amount is cleared, so a new amount places no order', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      render(<LiveAmount initial={20_000} config={tokensOn} />)
      await pick('USDT on Arbitrum One')
      await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')

      fireEvent.click(screen.getByRole('button', { name: 'Edit amount' }))
      fireEvent.click(await screen.findByTestId('clear-amount'))
      fireEvent.click(await screen.findByRole('button', { name: 'Add amount' }))
      for (const key of '3000000') fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
      fireEvent.click(screen.getByTestId('save-amount'))

      expect(await screen.findByTestId('bip21-address-copy')).toBeInTheDocument()
      await waitFor(async () => expect(await qrLightning()).toBe(fakeInvoice(30_000_000)))
      expect(tokenQuotes()).toHaveLength(1)
      expect(screen.queryByText(/Send exactly/)).not.toBeInTheDocument()
    })

    it('offers no wallet link for a bare Tron address', async () => {
      serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
      renderReceive(20_000, tokensOn)
      await pick('USDT on Tron')

      await screen.findByText('Send exactly 17.156 USDT on Tron')
      expect(screen.queryByRole('link', { name: 'Open in wallet' })).not.toBeInTheDocument()
    })
  })

  it('renders a simulated Solana option with a Solana Pay value', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], simulated: true })
    renderReceive(20_000, tokensOn)

    await pick('USDT on Solana Devnet')

    expect(await screen.findByText('Send exactly 17.156 USDT on Solana Devnet')).toBeInTheDocument()
    expect(screen.getByText(/^Quote by Simulated, valid for \d+:\d\d$/)).toBeInTheDocument()
    expect(await copiedQr()).toBe(solanaUri(20_000_000))
  })

  it('offers no token payment actions after the quote expires', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true, quoteTtlMs: 120_000 })
    browser.mobile = true
    share.can = true
    onTestFinished(() => {
      browser.mobile = false
      share.can = false
    })
    renderReceive(20_000, tokensOn)
    await pick('USDT on Arbitrum One')
    await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')
    expect(screen.getByRole('link', { name: 'Open in wallet' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeEnabled()
    await waitFor(() => {
      expect(screen.getByTestId('token-address-copy')).toBeVisible()
      expect(screen.getByTestId('token-amount-address-copy')).toBeVisible()
    })
    const from = qrValues.length

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
    onTestFinished(() => clock.mockRestore())
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    expect(screen.queryByText(/Send exactly/)).not.toBeInTheDocument()
    expect(qrValues.slice(from)).not.toContain(arbitrumUri(20_000_000))
    expect(screen.queryByRole('link', { name: 'Open in wallet' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-amount-address-copy')).not.toBeInTheDocument()
    expect(
      screen.queryAllByRole('button', { name: 'Copy QR code' }).filter((b) => !b.hasAttribute('disabled')),
    ).toEqual([])
    expect(screen.queryAllByRole('button', { name: 'Share' }).filter((b) => !b.hasAttribute('disabled'))).toEqual([])
    expect(tokenQuotes()).toHaveLength(1)
  })

  it('refuses a required Solana memo without exposing a token destination or QR', async () => {
    serve({
      modes: ['self'],
      addresses: [namedAddress('alice')],
      simulated: true,
      tokenTag: 'invoice',
      paymentURI: `${solanaUri(20_000_000)}&memo=invoice`,
    })
    renderReceive(20_000, tokensOn)
    const from = qrValues.length
    await pick('USDT on Solana Devnet')

    expect(await screen.findByText(/No quote for this token: .*memo/)).toBeInTheDocument()
    expect(screen.queryByText(/Send exactly/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(qrValues.slice(from).some((v) => v.includes(TOKEN_DEPOSITS['ffsim-usdtsol']))).toBe(false)
    expect(screen.queryAllByRole('button', { name: 'Share' }).filter((b) => !b.hasAttribute('disabled'))).toEqual([])
  })

  it('shows no QR for the old amount while the new amount is quoted', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    const { rerender } = renderReceive(20_000, tokensOn)
    await pick('USDT on Arbitrum One')
    expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
    const pending = holdQuotes(server, 'ff-usdtarbitrum')
    const from = qrValues.length

    rerender(receiveTree(30_000, tokensOn))
    await waitFor(() => expect(pending.held).toHaveLength(1))

    expect(qrValues.slice(from)).not.toContain(arbitrumUri(20_000_000))
    expect(screen.queryByText(/Send exactly/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    pending.release()
    expect(await screen.findByText('Send exactly 25.734 USDT on Arbitrum One')).toBeInTheDocument()
    expect(await copiedQr()).toBe(arbitrumUri(30_000_000))
  })

  it.each([20_000, 0])('renders nothing when no token option is advertised, at %i sats', async (sats) => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')] })
    renderReceive(sats, tokensOn)

    // One fetch: both rail hooks share the receiver's memoised payRequest (client 0.5.2).
    await waitFor(() => expect(payRequests()).toHaveLength(1))
    await waitFor(() => expect(callbacks()).toHaveLength(sats ? 1 : 0))
    await act(async () => {})
    expect(await stablecoinRows()).toEqual([])
  })

  it('asks for no token quote until a token method is picked', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, tokensOn)

    const sheet = await openFormats()
    expect(await within(sheet).findByRole('button', { name: /^USDT on Arbitrum One/ })).toBeInTheDocument()
    await waitFor(() => expect(callbacks()).toHaveLength(1))
    expect(tokenQuotes()).toHaveLength(0)
  })

  it('offers only the token methods whose bounds hold the amount', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(5_000, tokensOn)

    const sheet = await openFormats()
    await within(sheet).findByRole('button', { name: /^USDT on Arbitrum One/ })
    const rails = within(sheet).getAllByRole('button')
    expect(rails).toHaveLength(1)
    expect(rails[0]).toHaveTextContent('About 4.29 USDT')
  })

  it('lists every advertised rail before an amount is set, and asks for one when a rail is picked', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(0, tokensOn)
    const sheet = await openFormats()
    const arbitrum = await within(sheet).findByRole('button', { name: /^USDT on Arbitrum One/ })
    const rails = within(sheet).getAllByRole('button')
    expect(rails).toEqual([arbitrum, within(sheet).getByRole('button', { name: /^USDT on Tron/ })])
    for (const rail of rails) expect(rail).toHaveTextContent('Set an amount first')

    fireEvent.click(arbitrum)
    expect(await screen.findByText('Set an amount first')).toBeInTheDocument()
    expect(document.querySelector('input[name="receive-amount-sheet"]')).toBeInTheDocument()
    expect(screen.getByText(/Stablecoin payments are quoted for an exact amount/)).toBeInTheDocument()
    expect(tokenQuotes()).toHaveLength(0)
  })

  it('retries a failed token quote only on request and hides payment actions until it succeeds', async () => {
    const tokenErrors: Record<string, string> = { 'ff-usdtarbitrum': 'provider is busy' }
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true, tokenErrors })
    share.can = true
    onTestFinished(() => {
      share.can = false
    })
    renderReceive(20_000, tokensOn)
    await pick('USDT on Arbitrum One')
    await screen.findByText(/No quote for this token: .*provider is busy/)
    expect(tokenQuotes()).toHaveLength(1)

    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(tokenQuotes()).toHaveLength(1)
    const pending = holdQuotes(server, 'ff-usdtarbitrum')
    delete tokenErrors['ff-usdtarbitrum']
    fireEvent.click(screen.getByRole('button', { name: 'Get a new quote' }))
    await waitFor(() => expect(pending.held).toHaveLength(1))

    expect(screen.getByText('Getting quote…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Get a new quote' })).not.toBeInTheDocument()
    expect(screen.queryByText(/No quote for this token/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Copy QR code')).toBeDisabled()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-amount-address-copy')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()

    pending.release()
    expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
    expect(await copiedQr()).toBe(arbitrumUri(20_000_000))
    expect(screen.getByTestId('token-address-copy')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeEnabled()
    expect(tokenQuotes()).toHaveLength(2)
  })

  it('says why a token has no quote', async () => {
    serve({
      modes: ['self'],
      addresses: [namedAddress('alice')],
      tokens: true,
      tokenErrors: { 'ff-usdtarbitrum': 'paymentOption ff-usdtarbitrum is busy, try again shortly' },
    })
    share.can = true
    onTestFinished(() => {
      share.can = false
    })
    const { container } = renderReceive(20_000, tokensOn)

    await pick('USDT on Arbitrum One')

    const stage = container.querySelector('.receive-invoice-stage') as HTMLElement
    expect(await within(stage).findByText(/No quote for this token: .*busy/)).toBeInTheDocument()
    expect(within(stage).getByRole('button', { name: 'Get a new quote' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy QR code' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('token-address-copy')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
  })

  it('token rails are absent when receiveViaTokens is off', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000)

    await waitFor(() => expect(callbacks()).toHaveLength(1))
    expect(await stablecoinRows()).toEqual([])
    expect(payRequests()).toHaveLength(1)
  })

  it('receives tokens while ordinary Arkade and Bitcoin receives stay direct', async () => {
    serve({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })
    renderReceive(20_000, { receiveViaTokens: true })

    await pick('USDT on Arbitrum One')
    expect(await screen.findByText('Send exactly 17.156 USDT on Arbitrum One')).toBeInTheDocument()
    expect(await copiedQr()).toBe(arbitrumUri(20_000_000))
    expect(tokenQuotes()).toHaveLength(1)
    await copyPart('token')
    expect(copyToClipboard).toHaveBeenLastCalledWith(TOKEN_DEPOSITS['ff-usdtarbitrum'])

    await pickMethod('Arkade address')
    await copyPart('ark')
    expect(copyToClipboard).toHaveBeenLastCalledWith(`bitcoin:?ark=${DECODABLE_ARK}&amount=0.0002`)
    await pickMethod('Bitcoin address')
    await copyPart('btc')
    expect(copyToClipboard).toHaveBeenLastCalledWith(`bitcoin:${WALLET_BOARDING_ADDRESS}?amount=0.0002`)
    expect(
      callbacks()
        .map((url) => url.searchParams.get('paymentOption'))
        .sort(),
    ).toEqual(['ff-usdtarbitrum', 'lightning'])
  })
})
