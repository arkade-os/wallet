import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { appReloader } from '../App'
import { OperatorContext } from '../providers/operator'
import { ConfigContext } from '../providers/config'
import { FlowContext } from '../providers/flow'
import { ConnectContext, type ConnectContextProps } from '../providers/connect'
import { NavigationContext, Pages } from '../providers/navigation'
import { OptionsContext } from '../providers/options'
import { WalletContext, type WalletAuthState } from '../providers/wallet'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
} from './screens/mocks'
import { mockConnectContextValue, mockPayment } from './screens/connect-mocks'
import { SwapsContext } from '../providers/swaps'
import type { Outcome } from '@arkade-os/swap'
import { redirectToCallback } from '../lib/appIntent'
import { defaultPassword } from '../lib/constants'
import { detectJSCapabilities } from '../lib/jsCapabilities'
import { SettingsOptions } from '@/lib/types'

vi.mock('../lib/appIntent', async (original) => ({
  ...(await original<typeof import('../lib/appIntent')>()),
  redirectToCallback: vi.fn(),
}))

const PASSWORDLESS_AUTO_RELOAD_KEY = 'passwordless-auto-reload-attempted'

vi.mock('../lib/jsCapabilities', () => ({
  detectJSCapabilities: vi.fn().mockResolvedValue({ isSupported: true }),
}))

function renderApp({
  authState,
  initialized,
  unlockWallet = vi.fn<(password: string) => Promise<void>>().mockResolvedValue(undefined),
  screen: screenOverride = Pages.Init,
  option,
  flow = {},
  outcomeOf = () => undefined,
  dataReady,
  wallet = { nextRollover: 0, pubkey: 'stored-pubkey' },
  connect = {},
}: {
  authState: WalletAuthState
  initialized: boolean
  unlockWallet?: (password: string) => Promise<void>
  screen?: Pages
  option?: SettingsOptions
  flow?: Partial<typeof mockFlowContextValue>
  outcomeOf?: (id: string) => Outcome | undefined
  dataReady?: boolean
  wallet?: { nextRollover: number; pubkey?: string }
  connect?: Partial<ConnectContextProps>
}) {
  const navigate = vi.fn()

  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate, screen: screenOverride }}>
      <OperatorContext.Provider value={mockOperatorContextValue as any}>
        <ConfigContext.Provider value={{ ...mockConfigContextValue, configLoaded: true } as any}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, ...flow } as any}>
            <OptionsContext.Provider
              value={{ ...mockOptionsContextValue, ...(option !== undefined && { option }) } as any}
            >
              <WalletContext.Provider
                value={{
                  ...mockWalletContextValue,
                  authState,
                  initialized,
                  dataReady: dataReady ?? initialized,
                  unlockWallet,
                  walletLoaded: true,
                  wallet,
                }}
              >
                <SwapsContext.Provider value={{ outcomeOf } as never}>
                  <ConnectContext.Provider value={{ ...mockConnectContextValue, ...connect }}>
                    <App />
                  </ConnectContext.Provider>
                </SwapsContext.Provider>
              </WalletContext.Provider>
            </OptionsContext.Provider>
          </FlowContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>,
  )

  return { navigate, unlockWallet }
}

function setupTestEnvironment() {
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  vi.mocked(detectJSCapabilities).mockResolvedValue({ isSupported: true })
  vi.stubEnv('VITE_DEV_MNEMONIC', '')
  vi.stubEnv('VITE_DEV_NSEC', '')
}

describe('App startup routing', () => {
  beforeEach(() => {
    setupTestEnvironment()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('keeps passwordless wallets on loading and boots them in the background', async () => {
    const { navigate, unlockWallet } = renderApp({ authState: 'passwordless', initialized: false })

    await waitFor(() => expect(unlockWallet).toHaveBeenCalledWith(defaultPassword))
    expect(navigate).not.toHaveBeenCalledWith(Pages.Unlock)
  })

  it('shows unlock when authentication is required', async () => {
    const { navigate } = renderApp({ authState: 'locked', initialized: false })

    expect(await screen.findByText('Unlock')).toBeInTheDocument()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(Pages.Unlock))
  })

  it('shows unlock even when the wallet remains initialized', async () => {
    const { navigate } = renderApp({ authState: 'locked', initialized: true })

    expect(await screen.findByText('Unlock')).toBeInTheDocument()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(Pages.Unlock))
  })

  it('keeps authenticated but uninitialized wallets on loading', async () => {
    const { navigate, unlockWallet } = renderApp({ authState: 'authenticated', initialized: false })

    await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
    expect(unlockWallet).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalledWith(Pages.Unlock)
  })

  it('never mounts onboarding for a wallet that already exists', async () => {
    renderApp({ authState: 'authenticated', initialized: true })

    await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
    expect(screen.queryByText(/Welcome to Arkade/i)).toBeNull()
    expect(screen.queryByText(/Create wallet/i)).toBeNull()
  })

  it('holds on loading during dev auto-init from VITE_DEV_MNEMONIC instead of redirecting', async () => {
    vi.stubEnv('VITE_DEV_MNEMONIC', 'abandon abandon abandon abandon abandon about')
    const { navigate } = renderApp({ authState: 'locked', initialized: false })

    await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
    // while VITE_DEV_MNEMONIC auto-initializes the wallet we stay on loading, not unlock/init
    expect(navigate).not.toHaveBeenCalledWith(Pages.Unlock)
    expect(navigate).not.toHaveBeenCalledWith(Pages.Init)
  })

  const settingUp = { nextRollover: 0 }
  const words = 'abandon abandon abandon abandon abandon about'

  it('leaves a passkey wallet on the connect screen while its init is still running', async () => {
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: false,
      screen: Pages.InitConnect,
      wallet: settingUp,
      flow: { initInfo: { mnemonic: words, passkeyPrf: true } },
    })

    await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
    expect(navigate).not.toHaveBeenCalledWith(Pages.Init)
  })

  it('leaves an ordinary wallet on the connect screen while its init is still running', async () => {
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: false,
      screen: Pages.InitConnect,
      wallet: settingUp,
      flow: { initInfo: { mnemonic: words, password: defaultPassword } },
    })

    await waitFor(() => expect(screen.getByTestId('app')).toBeInTheDocument())
    expect(navigate).not.toHaveBeenCalledWith(Pages.Init)
  })

  it('keeps the connect screen up for a passkey wallet whose pubkey has just landed', async () => {
    renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      screen: Pages.InitConnect,
      flow: { initInfo: { mnemonic: words, passkeyPrf: true } },
    })

    expect(await screen.findByText('Connecting to operator')).toBeInTheDocument()
  })

  it('keeps the connect screen up for an ordinary wallet whose pubkey has just landed', async () => {
    renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      screen: Pages.InitConnect,
      flow: { initInfo: { mnemonic: words, password: defaultPassword } },
    })

    expect(await screen.findByText('Connecting to operator')).toBeInTheDocument()
  })

  it('holds a pending app intent until a passkey setup finishes', async () => {
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      screen: Pages.InitConnect,
      flow: {
        initInfo: { mnemonic: words, passkeyPrf: true },
        appIntent: { status: 'connect', callback: 'https://example.com/cb' },
      },
    })

    await screen.findByTestId('app')
    expect(navigate).not.toHaveBeenCalledWith(Pages.AppIntent)
  })

  it('schedules a single reload after passwordless auto-init failure', async () => {
    vi.useFakeTimers()
    const reloadSpy = vi.spyOn(appReloader, 'reload').mockImplementation(() => {})
    const unlockWallet = vi.fn().mockRejectedValue(new Error('backend init failed'))

    renderApp({ authState: 'passwordless', initialized: false, unlockWallet })

    await act(async () => {})
    await Promise.resolve()
    expect(unlockWallet).toHaveBeenCalledWith(defaultPassword)
    expect(sessionStorage.getItem(PASSWORDLESS_AUTO_RELOAD_KEY)).toBe('true')
    await vi.advanceTimersByTimeAsync(1000)
    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a second reload if one was already attempted in this session', async () => {
    vi.useFakeTimers()
    sessionStorage.setItem(PASSWORDLESS_AUTO_RELOAD_KEY, 'true')
    const reloadSpy = vi.spyOn(appReloader, 'reload').mockImplementation(() => {})
    const unlockWallet = vi.fn().mockRejectedValue(new Error('backend init failed'))

    renderApp({ authState: 'passwordless', initialized: false, unlockWallet })

    await act(async () => {})
    await Promise.resolve()
    expect(unlockWallet).toHaveBeenCalledWith(defaultPassword)
    await vi.advanceTimersByTimeAsync(1000)
    expect(reloadSpy).not.toHaveBeenCalled()
  })
})

describe('App intents', () => {
  beforeEach(() => {
    setupTestEnvironment()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('connect intent: verify navigate was called with Pages.AppIntent', async () => {
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      flow: { appIntent: { status: 'connect', callback: 'https://example.com/cb' } },
    })
    await screen.findByTestId('app')
    expect(navigate).toHaveBeenCalledWith(Pages.AppIntent)
  })

  it('keeps the loading screen up when returning to the wallet with a connect intent pending', async () => {
    renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      screen: Pages.Wallet,
      flow: { appIntent: { status: 'connect', callback: 'https://example.com/cb' } },
    })

    await screen.findByTestId('app')
    expect(screen.queryByTestId('desktop-nav-home')).not.toBeInTheDocument()
  })

  it('send intent: verify navigate was called with Pages.Wallet', async () => {
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: true,
      dataReady: false,
      flow: {
        appIntent: {
          status: 'send',
          request:
            'bitcoin:?ark=tark1qplnj2gett9j483fchy6chaxn4y52c4g7n5djh9xua3ywdxw0ldatc3e9xcj9xpx0r5tmr0dgvu2f4s352muklg0tcxx0scnnkraajy9jgz4xl&amount=0.001',
          callback: 'https://example.com/cb',
        },
      },
    })
    await screen.findByTestId('app')
    expect(navigate).toHaveBeenCalledWith(Pages.Wallet)
    expect(navigate).not.toHaveBeenCalledWith(Pages.SendForm)
  })
})

describe('Requests of connected apps', () => {
  beforeEach(() => {
    setupTestEnvironment()
  })
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['locked', { authState: 'locked', initialized: true }],
    ['starting', { authState: 'authenticated', initialized: false }],
    ['being set up', { authState: 'authenticated', initialized: true, wallet: { nextRollover: 0 } }],
  ] as const)('stay out of sight while the wallet is %s', async (_, state) => {
    renderApp({ ...state, connect: { requests: [mockPayment()] } })
    await screen.findByTestId('app')
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  })

  it('take Escape for themselves while one is open', async () => {
    const answer = vi.fn()
    const resetFlow = vi.fn()
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: true,
      flow: { resetFlow },
      connect: { answer, requests: [mockPayment()] },
    })
    await screen.findByTestId('app')
    navigate.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(resetFlow).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('Escape during an onchain app send', () => {
  beforeEach(() => {
    setupTestEnvironment()
    vi.mocked(redirectToCallback).mockClear()
  })
  afterEach(() => vi.unstubAllEnvs())

  const appIntent = {
    status: 'send' as const,
    request: 'bitcoin:bcrt1qrecipient',
    callback: 'https://app.example/return',
    started: true,
  }
  const committedIntent = { ...appIntent, committedOnchain: { swapId: 'rfq:owned', fundingTxid: 'funding-txid' } }
  const sendInfo = {
    address: 'bcrt1qrecipient',
    railId: 'onchain-swap',
    swapId: 'rfq:owned',
    txid: 'funding-txid',
    total: 1000,
  }

  it('navigates inside the wallet and retains the funded handoff until its own claim completes', async () => {
    let outcome: Outcome = 'funded'
    const resetFlow = vi.fn()
    const { navigate } = renderApp({
      authState: 'authenticated',
      initialized: true,
      screen: Pages.SendSuccess,
      flow: { appIntent, sendInfo, resetFlow },
      outcomeOf: () => outcome,
    })
    await screen.findByTestId('app')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(navigate).toHaveBeenCalledWith(Pages.Wallet)
    expect(resetFlow).not.toHaveBeenCalled()
    expect(redirectToCallback).not.toHaveBeenCalled()
    outcome = 'claimed'
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(redirectToCallback).toHaveBeenCalledWith(appIntent.callback, { status: 'sent', txid: 'funding-txid' })
    expect(resetFlow).toHaveBeenCalledOnce()
  })

  it('retains B through Escape after manual C replaces the editable send', async () => {
    let outcome: Outcome = 'funded'
    const resetFlow = vi.fn()
    renderApp({
      authState: 'authenticated',
      initialized: true,
      screen: Pages.Wallet,
      flow: { appIntent: committedIntent, sendInfo: { arkAddress: 'ark1manual', txid: 'manual-txid' }, resetFlow },
      outcomeOf: () => outcome,
    })
    await screen.findByTestId('app')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(redirectToCallback).not.toHaveBeenCalled()
    expect(resetFlow).not.toHaveBeenCalled()
    outcome = 'claimed'
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(redirectToCallback).toHaveBeenCalledWith(appIntent.callback, { status: 'sent', txid: 'funding-txid' })
  })

  it('reports sent from the wallet after returning internally from a claimed swap', async () => {
    const resetFlow = vi.fn()
    renderApp({
      authState: 'authenticated',
      initialized: true,
      screen: Pages.Wallet,
      flow: { appIntent, sendInfo, resetFlow },
      outcomeOf: () => 'claimed',
    })
    await screen.findByTestId('app')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(redirectToCallback).toHaveBeenCalledWith(appIntent.callback, { status: 'sent', txid: 'funding-txid' })
    expect(resetFlow).toHaveBeenCalledOnce()
  })
})
