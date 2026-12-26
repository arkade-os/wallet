import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '../../components/Toast'
import type { AppConnection, Pairing, PairingApp, PairingProblem } from '../../lib/connect/types'
import { ConnectContext } from '../../providers/connect'
import { NavigationContext } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import ConnectScreen from '../../screens/Connect/Index'
import { ADDRESS, APP_ID, mockApp, mockConnectContextValue, mockPairingApp } from './connect-mocks'
import { mockNavigationContextValue, mockOperatorContextValue } from './mocks'

vi.mock('../../components/Toast', () => ({ toast: vi.fn() }))

const connect = vi.fn()
const disconnect = vi.fn()
const goBack = vi.fn()
const leavePairing = vi.fn()

let set: (pairing?: Pairing) => void

const Page = ({ initial }: { initial?: Pairing }) => {
  const [pairing, setPairing] = useState(initial)
  set = setPairing
  const leave = () => {
    leavePairing()
    setPairing(undefined)
  }
  return (
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, goBack }}>
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <ConnectContext.Provider
          value={{ ...mockConnectContextValue, connect, disconnect, leavePairing: leave, pairing }}
        >
          <ConnectScreen />
        </ConnectContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>
  )
}

const show = (pairing?: Pairing) => render(<Page initial={pairing} />)
const ask = (app: Partial<PairingApp> = {}, sameName: AppConnection[] = [], sameSigningName: AppConnection[] = []) =>
  show({ step: 'asking', app: mockPairingApp(app), sameName, sameSigningName })
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const button = (name: string) => screen.getByRole('button', { name })
const tap = (name: string) => fireEvent.click(button(name))
const labels = () =>
  within(screen.getByRole('contentinfo'))
    .getAllByRole('button')
    .map((one) => one.textContent)
const heading = () => screen.getByRole('heading', { level: 1 }).textContent
const NOT_CONNECTED = ['Not connected. The app was not told. You can close it there.', { duration: 5000 }]

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  disconnect.mockResolvedValue(undefined)
})

afterEach(() => vi.useRealTimers())

describe('a link that cannot be used', () => {
  const refusals: Record<PairingProblem, [string, string]> = {
    off: ['Connecting apps is not supported yet', 'Nothing was connected.'],
    host: ["This browser can't answer apps. Use Arkade in another browser.", 'Nothing was connected.'],
    'other-tab': ['Another tab answers your apps. Requests show up there.', 'Nothing was connected.'],
    storage: ['Could not open connected apps. Check your browser storage and try again.', 'Nothing was connected.'],
    broken: ['This link does not work', 'It may be cut off. Copy it again in the app.'],
    expired: ['This link is too old', 'To connect it, start again in the app.'],
    used: ['You already used this link', 'To connect it, start again in the app.'],
    'spending-limit': [
      'This app needs more than Arkade can do',
      'It asks for a spending limit. Nothing was connected.',
    ],
    method: [
      'This app needs more than Arkade can do',
      "It asks for something this wallet can't do. Nothing was connected.",
    ],
    'signing-name': ['This signing name is reserved', "The app can't sign with it. Nothing was connected."],
    network: ['This app works on another network', 'Nothing was connected.'],
    operator: ['This app uses another operator', 'Nothing was connected.'],
  }

  it.each(Object.entries(refusals))('says why (%s)', (problem, [title, text]) => {
    show({ step: 'refused', problem: problem as PairingProblem })
    expect(heading()).toBe(title)
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(labels()).toEqual(['Close'])

    tap('Close')
    expect(leavePairing).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('the question', () => {
  it('says what the app can do, and that nobody checked who it is', () => {
    ask()
    expect(heading()).toBe('Connect this app?')
    expect(screen.getAllByText('“Skyvault”')[0].parentElement).toHaveTextContent('Unverified')
    expect(screen.getAllByText('“https://skyvault.example”')[0].parentElement).toHaveTextContent(/^Says it is from/)
    expect(screen.getByText(/^Arkade can't check who this is/)).toBeInTheDocument()
    expect(screen.getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual([
      'See your Arkade address and the payments to it',
      'See all your balances at any time, without asking',
      'Ask you to pay. You approve every payment',
      'Ask you to sign messages as“skyvault-v1”',
    ])
    expect(screen.getByText('Stays until you disconnect it')).toBeInTheDocument()
    expect(labels()).toEqual(['Connect', "Don't connect"])
  })

  it('lists only what the app asked for, and its end', () => {
    ask({ expiresAt: new Date(2027, 0, 31, 12).getTime(), methods: ['get_info'], signingName: undefined })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText(/same public key/)).toHaveTextContent(/recognize this wallet/)
    expect(screen.getByText(/^Ends on .*2027/)).toBeInTheDocument()
  })

  it('keeps the words of the app out of its own, and shows them in full in the details', () => {
    const name = 'Arkade security update. Tap Connect to keep your money safe'
    ask({ name })
    expect(screen.getByText('“Arkade security update. Tap Co…”')).toBeInTheDocument()
    expect(heading()).toBe('Connect this app?')

    const details = screen.getByText('Details').closest('details')!
    expect(details.open).toBe(false)
    expect(within(details).getByText(`“${name}”`)).toBeInTheDocument()
    expect(within(details).getByText('relay.example')).toBeInTheDocument()
    expect(within(details).getByText(APP_ID)).toBeInTheDocument()
    expect(within(details).getByText(mockOperatorContextValue.operatorInfo.url)).toBeInTheDocument()
  })

  it('takes a yes only 500 ms after it stands still, and never by default', () => {
    ask()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }))
    wait(400)
    tap('Connect')
    expect(connect).not.toHaveBeenCalled()
    wait(100)
    fireEvent.blur(window)
    fireEvent.focus(window)
    expect(button('Connect')).toBeDisabled()
    wait(500)
    tap('Connect')
    expect(connect.mock.calls).toEqual([[[]]])
  })
})

describe('saying no', () => {
  it.each(["Don't connect", 'Go back'])('leaves the page once, also on a double tap (%s)', (name) => {
    ask()
    const no = button(name)
    fireEvent.click(no)
    fireEvent.click(no)
    expect(leavePairing).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast).mock.calls).toEqual([NOT_CONNECTED])
  })

  it('is what Back and Escape mean, which only take the page away', () => {
    ask().unmount()
    expect(leavePairing).toHaveBeenCalledTimes(1)
    expect(goBack).not.toHaveBeenCalled()
    expect(vi.mocked(toast).mock.calls).toEqual([NOT_CONNECTED])
  })

  it('still works if the pairing went away by itself, or never was there', () => {
    const view = ask()
    act(() => set(undefined))
    expect(button('Connect')).toBeDisabled()
    tap("Don't connect")
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(leavePairing).not.toHaveBeenCalled()
    view.unmount()

    show()
    tap('Go back')
    expect(goBack).toHaveBeenCalledTimes(2)
  })
})

describe('an app with the same name', () => {
  const old = mockApp({ id: 'old-1' })
  const other = mockApp({ id: 'old-2' })
  const open = (...apps: AppConnection[]) => {
    ask({}, apps)
    wait(500)
    tap('Connect')
  }

  it('is a question of its own, which a double tap does not answer', () => {
    open(old)
    expect(heading()).toBe('You already have an app with this name')
    expect(labels()).toEqual(['Replace the old one', 'Keep both', "Don't connect"])
    tap('Replace the old one')
    tap('Keep both')
    expect(connect).not.toHaveBeenCalled()

    wait(500)
    tap('Replace the old one')
    expect(connect.mock.calls).toEqual([[['old-1']]])
  })

  it.each([
    [[old], 'Keep both', []],
    [[old, other], 'Replace the old ones', ['old-1', 'old-2']],
    [[old, other], 'Keep all', []],
  ])('can be kept or replaced (%#)', (apps, answer, replace) => {
    open(...apps)
    wait(500)
    tap(answer)
    expect(connect.mock.calls).toEqual([[replace]])
  })

  it('can end the whole thing', () => {
    open(old)
    tap("Don't connect")
    expect(connect).not.toHaveBeenCalled()
    expect(leavePairing).toHaveBeenCalledTimes(1)
  })

  it('does not matter once it has ended', () => {
    open(mockApp({ id: 'old-1', ended: { at: Date.now(), by: 'user' } }))
    expect(connect.mock.calls).toEqual([[[]]])
  })
})

describe('a signing name that is taken', () => {
  const taken = (over: Partial<AppConnection> = {}) => {
    const old = mockApp({ id: 'old-1', name: 'Other shop', ...over })
    ask({}, [], [old])
    wait(500)
    tap('Connect')
  }

  it('makes "no" the main answer, also if the other app has ended', () => {
    taken({ ended: { at: Date.now(), by: 'user' } })
    expect(heading()).toBe('Another app already signs with this name')
    expect(screen.getAllByText('“Other shop”')[0].parentElement).toHaveTextContent('Unverified')
    expect(labels()).toEqual(["Don't connect", "It's the same app"])
    expect(button("Don't connect")).toHaveClass('dark')
    expect(button("It's the same app")).toHaveClass('secondary')
    expect(button("It's the same app")).toBeDisabled()

    wait(500)
    tap("It's the same app")
    expect(connect.mock.calls).toEqual([[[]]])
  })

  it('asks about the old connection after that', () => {
    taken()
    wait(500)
    tap("It's the same app")
    expect(heading()).toBe('Replace the old connection?')
    expect(connect).not.toHaveBeenCalled()
    wait(500)
    tap('Replace the old one')
    expect(connect.mock.calls).toEqual([[['old-1']]])
  })
})

describe('connecting', () => {
  const app = mockPairingApp()

  it('says after 10 seconds that it takes long, and can be cancelled', () => {
    show({ step: 'connecting', app })
    expect(heading()).toBe('Connecting…')
    wait(9900)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    wait(100)
    expect(screen.getByRole('status')).toHaveTextContent('This takes longer than usual.')

    tap('Cancel')
    expect(leavePairing).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
  })

  it('tries again with the same answer about the old app', () => {
    ask({}, [mockApp({ id: 'old-1' })])
    wait(500)
    tap('Connect')
    wait(500)
    tap('Replace the old one')
    act(() => set({ step: 'connecting', app }))
    act(() => set({ step: 'failed', app }))
    expect(heading()).toBe('Could not connect')
    expect(labels()).toEqual(['Try again', 'Close'])

    wait(500)
    tap('Try again')
    expect(connect.mock.calls).toEqual([[['old-1']], [['old-1']]])
  })
})

describe('connected', () => {
  const connected = () => show({ step: 'connected', connection: mockApp() })

  it('shows the whole address to compare, and ends with Done', () => {
    connected()
    expect(heading()).toBe('Check the address in the app')
    const address = screen.getByText(ADDRESS.slice(4, 8)).parentElement!
    expect(address.textContent).toBe(ADDRESS)
    // Below the app it would be cut on a small phone
    const [app] = screen.getAllByText('“Skyvault”')
    expect(address.compareDocumentPosition(app)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    tap('Done')
    expect(leavePairing).toHaveBeenCalledTimes(1)
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(disconnect).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('disconnects if the app shows another address', async () => {
    connected()
    const no = button('Disconnect')
    fireEvent.click(no)
    fireEvent.click(no)
    await act(async () => {})
    expect(disconnect.mock.calls).toEqual([[APP_ID]])
    expect(goBack).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith('Disconnected. The app may still show you as connected.', { duration: 5000 })
  })
})
