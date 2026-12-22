import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '../../../components/Toast'
import type { AppConnection } from '../../../lib/connect/types'
import { ConfigContext } from '../../../providers/config'
import { ConnectContext, type ConnectContextProps } from '../../../providers/connect'
import { NavigationContext, Pages } from '../../../providers/navigation'
import ConnectedApps from '../../../screens/Settings/ConnectedApps'
import { ADDRESS, APP_ID, mockApp, mockAppPayment, mockConnectContextValue } from '../connect-mocks'
import { mockConfigContextValue, mockNavigationContextValue } from '../mocks'

vi.mock('../../../components/Toast', async (original) => ({ ...(await original<object>()), toast: vi.fn() }))
vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (text: string) => void }) => (
    <button type='button' onClick={() => onData('arkade+walletauth://scanned')}>
      a code
    </button>
  ),
}))

const disconnect = vi.fn()
const mute = vi.fn()
const navigate = vi.fn()
const openLink = vi.fn()

const HOUR = 3_600_000
const ago = (hours: number) => Date.now() - hours * HOUR

const show = (connect: Partial<ConnectContextProps> = {}, showBalance = true) =>
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
      <ConfigContext.Provider
        value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, showBalance } } as any}
      >
        <ConnectContext.Provider value={{ ...mockConnectContextValue, disconnect, mute, openLink, ...connect }}>
          <ConnectedApps />
        </ConnectContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>,
  )
const showApp = (app: Partial<AppConnection> = {}, connect: Partial<ConnectContextProps> = {}, showBalance = true) => {
  const view = show({ apps: [mockApp(app)], ...connect }, showBalance)
  fireEvent.click(rows()[0])
  return view
}
const rows = () => screen.getAllByRole('button').filter((one) => one.classList.contains('settings-row'))
const button = (name: string) => screen.getByRole('button', { name })
const text = () => document.body.textContent

beforeEach(() => {
  vi.clearAllMocks()
  disconnect.mockResolvedValue(undefined)
})

describe('the list of connected apps', () => {
  it('says how to start when it is empty', () => {
    show()
    expect(screen.getByText('No connected apps')).toBeInTheDocument()
    expect(screen.getByText('Start in an app. Then scan its code or paste its link here.')).toBeInTheDocument()
  })

  it('puts a payment nobody knows about first, then the last used, and what has ended last', () => {
    show({
      online: new Set(['new', 'used', 'muted']),
      apps: [
        mockApp({ id: 'new', name: 'New', createdAt: ago(3) }),
        mockApp({ id: 'gone', name: 'Gone', ended: { at: ago(1), by: 'user' } }),
        mockApp({ id: 'used', name: 'Used', lastRequestAt: ago(1) }),
        mockApp({ id: 'offline', name: 'Offline', lastRequestAt: ago(5) }),
        mockApp({ id: 'muted', name: 'Muted', lastRequestAt: ago(2), mutedUntil: Date.now() + HOUR }),
        mockApp({ id: 'unknown', name: 'Unknown', ended: { at: ago(9), by: 'app' } }),
      ],
      payments: [mockAppPayment({ app: 'unknown', state: 'unknown' })],
    })
    expect(rows().map(({ textContent }) => textContent)).toEqual([
      "U“Unknown”UnverifiedWe don't know yet if a payment was sent",
      'U“Used”UnverifiedConnected. Last request 1 hour ago',
      expect.stringMatching(/^M“Muted”UnverifiedMuted until /),
      'N“New”UnverifiedWaiting for the app',
      'O“Offline”UnverifiedOffline',
      expect.stringMatching(/^G“Gone”UnverifiedEnded on /),
    ])
    expect(screen.getByText('Ended').parentElement).toContainElement(rows()[5])
  })

  it('shows a name in quotes and cut, and an emoji as a whole', () => {
    show({ apps: [mockApp({ name: '🚀 rocket with a name that is much too long' })] })
    expect(rows()[0]).toHaveTextContent(/^🚀“🚀 rocket with a name that is m…”Unverified/u)
  })

  it.each<[Partial<ConnectContextProps>, string]>([
    [{ online: new Set() }, "You are offline. App requests can't reach you."],
    [{ clockWrong: true }, 'The clock of this device looks wrong. App requests are ignored until it is right.'],
    [{ host: 'other-tab', online: new Set() }, 'Another tab answers your apps. Requests show up there.'],
    [{ host: 'none', online: new Set() }, "This browser can't answer apps. Use Arkade in another browser."],
  ])('says why no request arrives (%#)', (connect, notice) => {
    show({ apps: [mockApp({ lastRequestAt: ago(1) })], ...connect })
    expect(text()).toContain(notice)
    if (connect.host) {
      expect(text()).toContain('Last request 1 hour ago')
      expect(text()).not.toMatch(/Connected\.|offline/i)
    }
  })
})

describe('one app', () => {
  it('shows what it can do, the address it knows, and the way back', () => {
    showApp({ lastRequestAt: ago(1) })
    expect(text()).toContain('Connected. Last request 1 hour ago')
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(screen.getByText(ADDRESS.slice(4, 8)).parentElement!.textContent).toBe(ADDRESS)
    expect(within(screen.getByText('Details').closest('details')!).getByText(APP_ID)).toBeInTheDocument()

    fireEvent.click(button('Go back'))
    expect(rows()).toHaveLength(1)
  })

  it('lists its payments with their state, the unknown ones on top', () => {
    const label = 'Two tickets for the show on Friday night'
    const payment = (id: string, over: object) => mockAppPayment({ id, ...over })
    showApp(
      { methods: ['get_info'] },
      {
        payments: [
          payment('1', { createdAt: ago(1) }),
          payment('2', { createdAt: ago(9), state: 'unknown', label, amount: 1250 }),
          payment('3', { createdAt: ago(3), state: 'not-sent' }),
          payment('4', { createdAt: ago(2), state: 'sending' }),
          payment('5', { app: 'another app' }),
        ],
      },
    )
    const list = screen.getAllByRole('list').at(-1)!
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.firstElementChild!.textContent)).toEqual([
      '1,250 satsNot known yet',
      '250 satsPaid',
      '250 satsSending',
      '250 satsNot sent',
    ])
    expect(items[0]).toHaveTextContent('Do not pay again. We are checking your payments.')
    expect(items[0]).toHaveTextContent('“Two tickets for the show on Fr…”')
    const details = within(items[0].querySelector('details')!)
    expect(details.getByText(`“${label}”`)).toBeInTheDocument()
    expect(details.getByText(ADDRESS.slice(4, 8)).parentElement!.textContent).toBe(ADDRESS)
  })

  it('hides the amounts of past payments together with the balance', () => {
    showApp({}, { payments: [mockAppPayment({ amount: 1250 })] }, false)
    expect(text()).toContain('Paid')
    expect(text()).not.toContain('1,250')
  })

  it.each([
    ['user', 'Disconnected. The app may still show you as connected.'],
    ['app', 'The app disconnected.'],
    ['time', 'To use it again, connect again in the app.'],
    ['wallet', 'Disconnected because your signer, operator or network changed. Connect again in the app.'],
  ] as const)('says who ended it, and offers nothing more (%s)', (by, reason) => {
    showApp({ ended: { at: ago(1), by } })
    expect(text()).toMatch(/Ended on /)
    expect(screen.getByText(reason)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Mute|Disconnect/ })).toBeNull()
  })

  it('can be muted for an hour, and heard again', () => {
    const view = showApp()
    fireEvent.click(button('Mute for 1 hour'))
    expect(mute).toHaveBeenCalledTimes(1)
    expect(mute.mock.calls[0][0]).toBe(APP_ID)
    expect(mute.mock.calls[0][1] - Date.now()).toBeGreaterThan(HOUR - 5000)
    view.unmount()

    showApp({ mutedUntil: Date.now() + HOUR })
    expect(text()).toContain('Muted until ')
    fireEvent.click(button('Unmute'))
    expect(mute).toHaveBeenLastCalledWith(APP_ID)
  })
})

describe('disconnecting', () => {
  const ask = () => {
    showApp()
    fireEvent.click(button('Disconnect'))
    return within(screen.getByRole('alertdialog'))
  }

  it('says first what it does not undo', () => {
    const dialog = ask()
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Disconnect this app?')
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      "It can't ask for anything or read your balance again. Payments you made and signatures you gave stay valid. The app still knows your address.",
    )
    fireEvent.click(dialog.getByRole('button', { name: 'Keep' }))
    expect(disconnect).not.toHaveBeenCalled()
  })

  it.each([
    ['is done', undefined, 'Disconnected. The app may still show you as connected.'],
    ['failed', new Error('storage'), 'Could not disconnect. Try again.'],
  ])('says so when it %s', async (_, err, message) => {
    if (err) disconnect.mockRejectedValue(err)
    const dialog = ask()
    await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Disconnect' })))
    expect(disconnect.mock.calls).toEqual([[APP_ID]])
    expect(vi.mocked(toast).mock.calls).toEqual([[message, { duration: 5000 }]])
  })
})

describe('connecting an app from here', () => {
  const add = () => {
    show()
    fireEvent.click(button('Connect an app'))
  }

  it('takes a pasted link to the connect page', () => {
    openLink.mockReturnValue(true)
    add()
    expect(button('Continue')).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'arkade+walletauth://pasted' } })
    fireEvent.click(button('Continue'))
    expect(openLink.mock.calls).toEqual([['arkade+walletauth://pasted']])
    expect(navigate.mock.calls).toEqual([[Pages.Connect]])
  })

  it('takes a scanned code there as well', () => {
    openLink.mockReturnValue(true)
    add()
    fireEvent.click(screen.getByRole('button', { name: /scan/i }))
    fireEvent.click(button('a code'))
    expect(openLink.mock.calls).toEqual([['arkade+walletauth://scanned']])
    expect(navigate.mock.calls).toEqual([[Pages.Connect]])
  })

  it('says so if the text is something else', () => {
    openLink.mockReturnValue(false)
    add()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'https://app.example' } })
    fireEvent.click(button('Continue'))
    expect(screen.getByText('This is not a connect link. Copy it again in the app.')).toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'nostr' } })
    expect(screen.queryByText(/This is not a connect link/)).toBeNull()
  })
})
