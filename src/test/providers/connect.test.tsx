import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { act, render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConnectAccess } from '../../lib/connect/access'
import type { HostView } from '../../lib/connect/host'
import { pendingLink, takeLaunchLink } from '../../lib/connect/links'
import { ConnectContext, ConnectProvider, type ConnectContextProps } from '../../providers/connect'
import { DevModeContext } from '../../providers/devMode'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import {
  mockDevModeContextValue,
  mockNavigationContextValue,
  mockOperatorContextValue,
  mockWalletContextValue,
} from '../screens/mocks'

const mocks = vi.hoisted(() => ({ start: vi.fn(), open: vi.fn(), close: vi.fn() }))
vi.mock('../../lib/connect/host', () => ({ startHost: mocks.start }))

let connect: ConnectContextProps
function Capture() {
  connect = useContext(ConnectContext)
  return null
}

const navigate = vi.fn()
const access = createConnectAccess(crypto.getRandomValues(new Uint8Array(32)))
const link = 'arkade+walletauth://app?state=demo'
function Wallet({
  devMode = false,
  locked = false,
  pubkey = 'first',
}: {
  devMode?: boolean
  locked?: boolean
  pubkey?: string
}) {
  return (
    <DevModeContext.Provider value={{ ...mockDevModeContextValue, devMode }}>
      <NavigationContext.Provider
        value={{ ...mockNavigationContextValue, navigate, screen: locked ? Pages.Unlock : Pages.Wallet }}
      >
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <WalletContext.Provider
            value={{
              ...mockWalletContextValue,
              connectAccess: access,
              wallet: { pubkey, network: 'regtest', nextRollover: 0 },
              svcWallet: {} as ServiceWorkerWallet,
              dataReady: true,
              initialized: true,
              authState: locked ? 'locked' : 'authenticated',
            }}
          >
            <ConnectProvider>
              <Capture />
            </ConnectProvider>
          </WalletContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    </DevModeContext.Provider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_CONNECT_ENABLED', 'false')
  Object.defineProperty(navigator, 'locks', { value: { request: vi.fn() }, configurable: true })
  vi.stubGlobal('BroadcastChannel', class {})
  mocks.start.mockImplementation((_access, _read, show: (view: HostView) => void) => {
    show({ host: 'this-tab', requests: [], payments: [], online: new Set(), apps: [], clockWrong: false })
    return { open: mocks.open, close: mocks.close }
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'locks')
  sessionStorage.clear()
  history.replaceState(null, '', '/')
})

describe('the Connect provider', () => {
  it('does not open a host when off and still explains a pasted link', () => {
    render(<Wallet />)
    expect(connect.enabled).toBe(false)
    expect(connect.openLink('ordinary text')).toBe(false)
    act(() => {
      expect(connect.openLink(link)).toBe(true)
    })
    expect(connect.pairing).toEqual({ step: 'refused', problem: 'off' })
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it('keeps the launch link through unlock and picks up a later one', async () => {
    vi.stubEnv('VITE_CONNECT_ENABLED', 'true')
    history.replaceState(null, '', '/#' + encodeURIComponent('web+arkade:' + encodeURIComponent(link)))
    takeLaunchLink()
    const { rerender } = render(<Wallet locked />)
    expect(mocks.start).not.toHaveBeenCalled()
    expect(pendingLink()).toBe(link)
    rerender(<Wallet />)
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith(link))
    expect(pendingLink()).toBeUndefined()
    expect(navigate).toHaveBeenCalledWith(Pages.Connect)
    act(() => {
      history.replaceState(null, '', '/link?uri=' + encodeURIComponent(link + '2'))
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(mocks.open).toHaveBeenLastCalledWith(link + '2')
    expect(pendingLink()).toBeUndefined()
  })

  it('starts in developer mode and keeps the same host when the service worker restarts', async () => {
    const { rerender } = render(<Wallet devMode />)
    await waitFor(() => expect(connect.host).toBe('this-tab'))
    rerender(<Wallet devMode />)
    expect(mocks.start).toHaveBeenCalledTimes(1)
    rerender(<Wallet devMode pubkey='second' />)
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2))
    expect(mocks.close).toHaveBeenCalledTimes(1)
    rerender(<Wallet locked devMode />)
    expect(mocks.close).toHaveBeenCalledTimes(2)
    expect(connect.host).toBe('none')
  })

  it('refuses to answer without Web Locks', () => {
    Reflect.deleteProperty(navigator, 'locks')
    render(<Wallet devMode />)
    act(() => {
      connect.openLink(link)
    })
    expect(connect.pairing).toEqual({ step: 'refused', problem: 'host' })
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it('shows a storage error if it cannot open the encrypted store', async () => {
    mocks.start.mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })
    render(<Wallet devMode />)
    act(() => {
      connect.openLink(link)
    })
    await waitFor(() => expect(connect.pairing).toEqual({ step: 'refused', problem: 'storage' }))
  })
})
