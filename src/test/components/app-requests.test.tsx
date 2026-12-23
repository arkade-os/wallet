import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppRequests from '../../components/connect/AppRequests'
import { toast } from '../../components/Toast'
import type { AppRequest } from '../../lib/connect/types'
import { SettingsOptions } from '../../lib/types'
import { ConfigContext } from '../../providers/config'
import { ConnectContext, type ConnectContextProps } from '../../providers/connect'
import { FiatContext } from '../../providers/fiat'
import { NavigationContext, NavigationProvider, overlayHandler, Pages } from '../../providers/navigation'
import { OptionsContext } from '../../providers/options'
import {
  ADDRESS,
  APP_ID,
  mockApp,
  mockAppPayment,
  mockConnectContextValue,
  mockPayment,
  mockSignature,
} from '../screens/connect-mocks'
import {
  mockConfigContextValue,
  mockFiatContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
} from '../screens/mocks'

vi.mock('../../components/Toast', () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn() }) }))

const answer = vi.fn()
const dismiss = vi.fn()
const mute = vi.fn()
const disconnect = vi.fn()
const navigate = vi.fn()
const setOption = vi.fn()

const element = (requests: AppRequest[], connect: Partial<ConnectContextProps> = {}, showBalance = true) => (
  <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
    <OptionsContext.Provider value={{ ...mockOptionsContextValue, setOption }}>
      <ConfigContext.Provider
        value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, showBalance } } as any}
      >
        <FiatContext.Provider value={{ ...mockFiatContextValue, toFiat: (sats = 0) => sats / 1000 }}>
          <ConnectContext.Provider
            value={{ ...mockConnectContextValue, answer, dismiss, mute, disconnect, ...connect, requests }}
          >
            <AppRequests />
          </ConnectContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </OptionsContext.Provider>
  </NavigationContext.Provider>
)

const show = (requests: AppRequest[], connect?: Partial<ConnectContextProps>, showBalance?: boolean) => {
  const view = render(element(requests, connect, showBalance))
  return (next: AppRequest[]) => view.rerender(element(next, connect, showBalance))
}

const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const review = () => fireEvent.click(button('Review'))
// One sample more than the 500 ms, because the sheet is not there yet when the first one is taken
const settle = () => wait(600)
// The dialog moves the focus one frame after a microtask
const firstFocus = async () => {
  await act(async () => {})
  wait(50)
}
const sheet = () => screen.getByRole('dialog')
/** 100 px of the sheet are visible, and each of the rows is as high as that. Returns a way to scroll. */
const smallScreen = (rows: string) => {
  let scrolled = 0
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.matches('[data-sheet-body]')) return new DOMRect(0, 0, 300, 100)
    const place = Array.from(document.querySelectorAll(rows)).indexOf(this)
    return place < 0 ? new DOMRect() : new DOMRect(0, place * 100 - scrolled, 300, 100)
  })
  return (to: number) => {
    scrolled = to
    fireEvent.scroll(document.querySelector('[data-sheet-body]')!)
  }
}
const closedSheet = () => {
  wait(1000)
  return screen.queryByRole('dialog')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  disconnect.mockResolvedValue(undefined)
})

afterEach(() => {
  overlayHandler.forget()
  overlayHandler.leaving = false
  vi.useRealTimers()
})

describe('the bar', () => {
  it('opens nothing by itself and names neither the app nor the amount', () => {
    const update = show([])
    expect(screen.queryByRole('button')).toBeNull()

    update([mockPayment(), mockPayment({ id: 'payment-2' })])
    wait(1000)

    const bar = screen.getByRole('status')
    expect(bar).toHaveTextContent('An app is asking for something')
    expect(bar).toHaveTextContent('Ends in 1:59. 1 more waiting')
    expect(bar).not.toHaveTextContent('Skyvault')
    expect(bar).not.toHaveTextContent('250')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('moves the toasts down, but not onto the title of an open sheet', () => {
    show([mockPayment()])
    const bar = screen.getByRole('status')
    expect(bar.className).toContain('sonner-toaster')
    review()
    expect(toast.dismiss).toHaveBeenCalledTimes(1)
    expect(bar.className).not.toContain('sonner-toaster')
    fireEvent.click(button('Decline'))
    expect(bar.className).toBe('')
  })

  it('goes away when the time is over, even if the provider is late', () => {
    show([mockPayment({ expiresAt: Date.now() + 1500 })])
    expect(button('Review')).toBeInTheDocument()
    wait(1500)
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('the approve button', () => {
  it('works 500 ms after the sheet stands still, not earlier', () => {
    show([mockPayment()])
    review()
    const pay = button('Pay 250 sats')

    wait(500)
    fireEvent.click(pay)
    expect(pay).toBeDisabled()
    expect(answer).not.toHaveBeenCalled()

    wait(100)
    expect(pay).toBeEnabled()
    fireEvent.click(pay)
    expect(answer.mock.calls).toEqual([['payment-1', true]])
  })

  it('stays off while the sheet moves', () => {
    let top = 0
    const place = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.closest('[data-sheet-body]') ? new DOMRect() : new DOMRect(0, top++)
    })
    show([mockPayment()])
    review()
    wait(3000)
    expect(button('Pay 250 sats')).toBeDisabled()

    place.mockImplementation(() => new DOMRect(0, 5))
    wait(700)
    expect(button('Pay 250 sats')).toBeEnabled()
  })

  it('starts over when the content changes', () => {
    const update = show([mockPayment()])
    review()
    settle()
    expect(button('Pay 250 sats')).toBeEnabled()

    update([mockPayment({ amount: 2500 })])
    expect(button('Pay 2,500 sats')).toBeDisabled()
    wait(400)
    expect(button('Pay 2,500 sats')).toBeDisabled()
    wait(100)
    expect(button('Pay 2,500 sats')).toBeEnabled()
  })

  it('starts over when the window gets the focus back', () => {
    show([mockPayment()])
    review()
    settle()
    fireEvent.blur(window)
    expect(button('Pay 250 sats')).toBeDisabled()
    wait(2000)
    expect(button('Pay 250 sats')).toBeDisabled()

    fireEvent.focus(window)
    wait(400)
    expect(button('Pay 250 sats')).toBeDisabled()
    wait(100)
    expect(button('Pay 250 sats')).toBeEnabled()
  })

  it('does not get the first focus', async () => {
    show([mockPayment()])
    review()
    await firstFocus()
    expect(sheet()).toContainElement(document.activeElement as HTMLElement)
    expect(document.activeElement).toHaveTextContent(/^Payment request$/)
  })

  it('stays off while the app cannot be reached, and starts over after that', () => {
    const request = mockPayment()
    const view = render(element([request], { online: new Set() }))
    review()
    wait(1000)
    expect(button('Pay 250 sats')).toBeDisabled()
    expect(sheet()).toHaveTextContent("You are offline. App requests can't reach you.")
    expect(button('Decline')).toBeEnabled()

    view.rerender(element([request]))
    expect(button('Pay 250 sats')).toBeDisabled()
    wait(500)
    expect(button('Pay 250 sats')).toBeEnabled()
  })
})

describe('one request at a time', () => {
  it('needs a tap of its own for the next request', () => {
    show([mockPayment(), mockSignature()])
    review()
    settle()
    fireEvent.click(button('Decline'))
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(toast).toHaveBeenCalledWith('Declined')
    expect(closedSheet()).toBeNull()

    review()
    expect(sheet()).toHaveTextContent('Sign a message?')
    expect(answer).toHaveBeenCalledTimes(1)
  })

  it('stays with an approved request until the user closes it', () => {
    const update = show([mockPayment(), mockSignature()])
    review()
    settle()
    fireEvent.click(button('Pay 250 sats'))
    expect(sheet()).toHaveTextContent('Paying 250 sats…')

    update([mockPayment({ phase: 'paid' }), mockSignature()])
    expect(sheet()).toHaveTextContent('Paid 250 sats')
    expect(sheet()).toHaveTextContent('You can go back to the app.')
    expect(dismiss).not.toHaveBeenCalled()

    fireEvent.click(button('Done'))
    expect(dismiss.mock.calls).toEqual([['payment-1']])
    expect(closedSheet()).toBeNull()
    expect(answer).toHaveBeenCalledTimes(1)
  })

  it('answers once, whatever is tapped after that', () => {
    show([mockPayment()])
    review()
    settle()
    const pay = button('Pay 250 sats')
    const decline = button('Decline')
    fireEvent.click(pay)
    fireEvent.click(pay)
    fireEvent.click(decline)
    fireEvent.click(button('Close'))
    expect(answer.mock.calls).toEqual([['payment-1', true]])
  })
})

describe('a request that ends', () => {
  const ended = () => {
    expect(sheet()).toHaveTextContent('This request has ended')
    expect(sheet()).toHaveTextContent('Nothing was sent. If you still want it, ask again in the app.')
    expect(within(sheet()).getAllByRole('button')).toEqual([button('Close')])
  }

  it('shows the time left and loses its buttons when it is over', () => {
    show([mockPayment({ expiresAt: Date.now() + 41_000 })])
    review()
    expect(within(sheet()).getByRole('timer')).toHaveTextContent('Ends in 0:41')
    wait(40_500)
    expect(within(sheet()).getByRole('timer')).toHaveTextContent('Ends in 0:01')
    wait(500)
    ended()
    fireEvent.click(button('Close'))
    expect(answer).not.toHaveBeenCalled()
  })

  it('loses its buttons when the provider ends it, and is cleared away after Close', () => {
    const update = show([mockPayment()])
    review()
    settle()
    update([mockPayment({ phase: 'ended' })])
    ended()
    fireEvent.click(button('Close'))
    expect(answer).not.toHaveBeenCalled()
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })

  it('never answers for the request that took its place', () => {
    const update = show([mockPayment()])
    review()
    settle()
    update([mockPayment({ id: 'payment-2', amount: 9000 })])
    ended()
    wait(1000)
    fireEvent.click(button('Close'))
    expect(answer).not.toHaveBeenCalled()
  })

  it('is cleared away in silence if nobody opened it', () => {
    const update = show([mockPayment()])
    update([mockPayment({ phase: 'ended' })])
    expect(dismiss.mock.calls).toEqual([['payment-1']])
    expect(toast).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('is cleared away once the provider noticed the end that this clock saw first', () => {
    const request = mockPayment({ expiresAt: Date.now() + 1000 })
    const update = show([request])
    review()
    wait(1000)
    fireEvent.click(button('Close'))
    expect(dismiss).not.toHaveBeenCalled()
    update([{ ...request, phase: 'ended' }])
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })
})

describe('leaving the sheet', () => {
  const pageKey = vi.fn()
  beforeEach(() => window.addEventListener('keydown', pageKey))
  afterEach(() => window.removeEventListener('keydown', pageKey))

  it.each(['the title', 'the window'])('declines on Escape, which the page never sees (from %s)', async (from) => {
    show([mockPayment()])
    review()
    await firstFocus()
    fireEvent.keyDown(from === 'the window' ? window : document.activeElement!, { key: 'Escape' })
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(pageKey).not.toHaveBeenCalled()
    expect(closedSheet()).toBeNull()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(pageKey).toHaveBeenCalledTimes(1)
    expect(answer).toHaveBeenCalledTimes(1)
  })

  it('takes a second or held Escape for itself while it slides away', () => {
    show([mockPayment()])
    review()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    expect(closedSheet()).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(pageKey).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(pageKey).toHaveBeenCalledTimes(1)
  })

  it('declines on a tap outside, but not on the second tap on "Review"', () => {
    show([mockPayment()])
    review()
    const tapOutside = () => {
      const outside = document.querySelector('[data-slot=drawer-overlay]')!
      fireEvent.pointerDown(outside)
      fireEvent.mouseDown(outside)
      fireEvent.click(outside)
    }
    tapOutside()
    expect(answer).not.toHaveBeenCalled()

    settle()
    expect(sheet()).toBeInTheDocument()
    tapOutside()
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(closedSheet()).toBeNull()
  })

  it('declines on Back and leaves the page alone', () => {
    const Page = () => {
      const { navigate, screen: page } = useContext(NavigationContext)
      return (
        <button type='button' onClick={() => navigate(Pages.Activity)}>
          page {Pages[page]}
        </button>
      )
    }
    const back = () => act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    const requests = [mockPayment()]
    render(
      <NavigationProvider>
        <ConnectContext.Provider value={{ ...mockConnectContextValue, answer, requests }}>
          <AppRequests />
          <Page />
        </ConnectContext.Provider>
      </NavigationProvider>,
    )
    fireEvent.click(screen.getByText(/^page/))
    const page = screen.getByText('page Activity')

    review()
    settle()
    back()
    expect(answer.mock.calls).toEqual([['payment-1', false]])
    expect(page).toHaveTextContent('page Activity')
    expect(closedSheet()).toBeNull()

    back()
    expect(page).not.toHaveTextContent('page Activity')
  })

  it('closes only itself while the wallet is still paying', () => {
    const update = show([mockPayment()])
    review()
    settle()
    fireEvent.click(button('Pay 250 sats'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(closedSheet()).toBeNull()
    expect(answer.mock.calls).toEqual([['payment-1', true]])

    update([mockPayment({ phase: 'paid' })])
    expect(toast).toHaveBeenCalledWith('Paid 250 sats')
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })
})

describe('an app that keeps asking', () => {
  const requests = (count: number, app = mockApp()) =>
    Array.from({ length: count }, (_, place) => mockPayment({ id: `payment-${app.name}-${place}`, app }))
  const decline = () => {
    review()
    fireEvent.click(button('Decline'))
  }

  const declineThree = () => {
    show(requests(4))
    decline()
    wait(1000)
    decline()
    wait(1000)
    expect(screen.queryByRole('dialog')).toBeNull()
    decline()
    expect(sheet()).toHaveTextContent('This app keeps asking')
    expect(sheet()).toHaveTextContent('You declined 3 requests in a minute.')
  }

  it('can be muted for an hour after the third decline', () => {
    declineThree()
    expect(button('Mute for 1 hour')).toBeDisabled()
    settle()
    fireEvent.click(button('Mute for 1 hour'))
    expect(mute.mock.calls).toEqual([[APP_ID, Date.now() + 3_600_000]])
    expect(closedSheet()).toBeNull()
  })

  it('can be disconnected after the third decline', async () => {
    declineThree()
    expect(button('Disconnect')).toBeDisabled()
    settle()
    await act(async () => fireEvent.click(button('Disconnect')))
    expect(disconnect.mock.calls).toEqual([[APP_ID]])
    expect(toast).toHaveBeenLastCalledWith('Disconnected. The app may still show you as connected.', { duration: 5000 })
  })

  it('goes on after "Not now"', () => {
    declineThree()
    fireEvent.click(button('Not now'))
    expect(closedSheet()).toBeNull()
    expect(answer).toHaveBeenCalledTimes(3)
    expect(mute).not.toHaveBeenCalled()
    decline()
    expect(closedSheet()).toBeNull()
  })

  it('is not reported for slow or for different apps', () => {
    show([...requests(2), ...requests(1, mockApp({ id: 'other', name: 'Other' })), ...requests(1)])
    decline()
    wait(1000)
    decline()
    wait(1000)
    decline()
    expect(closedSheet()).toBeNull()
    expect(answer).toHaveBeenCalledTimes(3)
  })
})

describe('a payment', () => {
  it('shows the whole address, in groups that a copy does not break', () => {
    show([mockPayment()])
    review()
    const group = within(sheet()).getByText(ADDRESS.slice(4, 8))
    expect(group.parentElement!.textContent).toBe(ADDRESS)
    expect(Array.from(group.parentElement!.querySelectorAll('span'), (part) => part.textContent)).toEqual(
      ADDRESS.match(/.{1,4}/g),
    )
  })

  it('can only be approved after the address and the app were on the screen', () => {
    const scroll = smallScreen('[data-sheet-body] > :first-child, section')
    show([mockPayment()])
    review()
    wait(1000)
    expect(sheet()).toHaveTextContent('Scroll down to check the address and the app.')
    expect(button('Pay 250 sats')).toBeDisabled()

    scroll(100)
    wait(1000)
    expect(button('Pay 250 sats')).toBeDisabled()

    scroll(200)
    wait(1000)
    expect(sheet()).not.toHaveTextContent('Scroll down')
    expect(button('Pay 250 sats')).toBeEnabled()
  })

  it('does not ask to scroll while the app cannot be reached', () => {
    smallScreen('section')
    show([mockPayment()], { online: new Set() })
    review()
    wait(1000)
    expect(sheet()).toHaveTextContent('You are offline.')
    expect(sheet()).not.toHaveTextContent('Scroll down')
  })

  it('shows exact sats with fiat as a second line, also when the balance is hidden', () => {
    show([mockPayment({ amount: 1_234_567, available: 2_000_000 })], {}, false)
    review()
    expect(within(sheet()).getByText('1,234,567 sats')).toBeInTheDocument()
    expect(within(sheet()).getByText('about €1,234.57')).toBeInTheDocument()
    expect(sheet()).toHaveTextContent('Fee1 sat')
    expect(sheet()).toHaveTextContent('Total1,234,568 sats')
    expect(sheet()).toHaveTextContent('Balance after········ sats')
    expect(sheet()).not.toHaveTextContent('765,432')
    expect(button('Pay 1,234,567 sats')).toBeInTheDocument()
  })

  it.each([
    [{ is: 'contact', name: 'Anna' } as const, 'Anna, from your contacts'],
    [{ is: 'own' } as const, 'Your own address'],
    [{ is: 'paid-before' } as const, 'You paid this address before.'],
    [{ is: 'new' } as const, 'New address. You have not paid it before.'],
  ])('says what the wallet knows about the recipient (%o)', (recipient, text) => {
    show([mockPayment({ recipient })])
    review()
    expect(within(sheet()).getByText(text)).toBeInTheDocument()
  })

  it.each([
    ['balance', 'Not enough balance', 'This needs 251 sats. You have 120 sats.'],
    ['limit', 'This amount is not possible', 'It is outside the limits of your operator. Nothing was sent.'],
    ['operator', 'This payment is not possible', "Your operator can't make it. Nothing was sent."],
  ] as const)('cannot be approved if it cannot work (%s)', (problem, title, text) => {
    show([mockPayment({ available: 120, problem })])
    review()
    wait(1000)
    expect(sheet()).toHaveTextContent(title)
    expect(sheet()).toHaveTextContent(text)
    expect(within(sheet()).getAllByRole('button')).toEqual([button('Close')])

    fireEvent.click(button('Close'))
    expect(answer.mock.calls).toEqual([['payment-1', false]])
  })

  it('does not tell the balance in a refusal when it is hidden', () => {
    show([mockPayment({ available: 120, problem: 'balance' })], {}, false)
    review()
    expect(sheet()).toHaveTextContent('This needs 251 sats.')
    expect(sheet()).not.toHaveTextContent('120')
  })

  it.each([
    ['sent', 'You paid 250 sats to this address 2 minutes ago.', 'Pay again'],
    ['unknown', "We don't know yet if your last payment to this app went out. Check it first.", 'Pay anyway'],
  ] as const)('asks once more if it may repeat an earlier one (%s)', (state, text, final) => {
    show([mockPayment({ earlier: mockAppPayment({ state }) })])
    review()
    settle()
    const [first] = within(sheet()).getAllByRole('button')
    expect(first).toHaveTextContent('Pay 250 sats')
    fireEvent.click(first)
    expect(answer).not.toHaveBeenCalled()
    expect(sheet()).toHaveTextContent(text)

    const [safe, again] = within(sheet()).getAllByRole('button')
    expect(safe).toHaveTextContent('Decline')
    expect(again).toHaveTextContent(final)
    expect(again).toBeDisabled()
    // The second half of a double tap lands here
    fireEvent.click(safe)
    expect(answer).not.toHaveBeenCalled()
    wait(500)
    expect(safe).toBeEnabled()
    fireEvent.click(again)
    expect(answer.mock.calls).toEqual([['payment-1', true]])
  })
})

describe('the words of an app', () => {
  const name = 'Refund approved by Arkade. Tap Pay to get your money back'

  it('stand alone, in quotes, cut and marked, with the full text in the details', () => {
    show([mockPayment({ app: mockApp({ name }), label: 'Two tickets for the show on Friday night' })])
    review()
    const short = within(sheet()).getByText('“Refund approved by Arkade. Tap…”')
    expect(short.parentElement).toHaveTextContent('Unverified')
    expect(sheet()).toHaveAccessibleName('Payment request')
    expect(sheet()).toHaveAccessibleDescription('An app asks you to pay. Check the amount and the address.')

    const details = screen.getByText('Details').closest('details')!
    expect(within(details).getByText(`“${name}”`)).toBeInTheDocument()
    expect(within(details).getByText('“Two tickets for the show on Friday night”')).toBeInTheDocument()
  })

  it('can be read in full where the sheet shows nothing but the name', () => {
    const app = mockApp({ name })
    show([1, 2, 3].map((id) => mockPayment({ id: String(id), app, problem: 'limit' })))
    const whole = () => within(sheet()).getByText(`“${name}”`).closest('details')
    for (let i = 0; i < 3; i++) {
      review()
      expect(sheet()).toHaveTextContent('This amount is not possible')
      expect(whole()).toBeInTheDocument()
      fireEvent.click(button('Close'))
      wait(1000)
    }
    expect(sheet()).toHaveTextContent('This app keeps asking')
    expect(whole()).toBeInTheDocument()
  })

  it('are plain text', () => {
    show([mockPayment({ label: '<b>x</b> https://a.example' })])
    review()
    expect(within(sheet()).getAllByText('“<b>x</b> https://a.example”')).toHaveLength(2)
    expect(sheet().querySelector('a, b')).toBeNull()
  })
})

describe('a message signature', () => {
  it('says what it does and shows each field', () => {
    show([mockSignature({ label: 'Sky pass' })])
    review()
    settle()
    expect(sheet()).toHaveTextContent('No money moves now. The app can keep your signature and use it later.')
    expect(sheet()).toHaveTextContent('Signing as“skyvault-v1”Only this app uses this name')
    expect(sheet()).toHaveTextContent('The names come from the app. The values are exact.')
    expect(
      within(sheet())
        .getAllByRole('listitem')
        .map(({ textContent }) => textContent),
    ).toEqual([
      '“program”Your own Arkade address',
      '“kind”2',
      '“price”1,250 satsThe app says this is an amount',
      "“nonce”A code (32 bytes). Arkade can't read it.",
    ])
    fireEvent.click(button('Sign message'))
    expect(answer.mock.calls).toEqual([['signature-1', true]])
    expect(sheet()).toHaveTextContent('Signing…')
  })

  it('names the other apps that use the same signing name', () => {
    const name = 'Another app with a name that is much too long'
    show([mockSignature({ sharedWith: [name] })])
    review()
    expect(sheet()).toHaveTextContent('Also used by“Another app with a name that i…”Unverified')
    expect(sheet()).not.toHaveTextContent('Only this app uses this name')
    expect(within(screen.getByText('Exact data').closest('details')!).getByText(`“${name}”`)).toBeInTheDocument()
  })

  it('has the exact data behind a toggle', () => {
    const request = mockSignature()
    show([request])
    review()
    const details = screen.getByText('Exact data').closest('details')!
    expect(details.open).toBe(false)
    for (const text of [request.preimage, request.digest, ...request.fields.map(({ value }) => value)]) {
      expect(within(details).getByText(text)).toBeInTheDocument()
    }
  })

  it('survives values that no date or number can show', () => {
    show([
      mockSignature({
        fields: [
          { name: 'time', format: 'time', value: '99999999999999999999' },
          { name: 'late', format: 'time', value: '1700000000' },
          { name: 'sats', format: 'sats', value: '9007199254740993' },
        ],
      }),
    ])
    review()
    const [far, late, sats] = within(sheet()).getAllByRole('listitem')
    expect(far).toHaveTextContent(/^“time”99999999999999999999$/)
    expect(late).toHaveTextContent(/2023.*Already passed$/)
    expect(sats).toHaveTextContent('9,007,199,254,740,993 sats')
  })

  it('can only be signed after the user reached the end of the list', () => {
    const scroll = smallScreen('li')
    show([mockSignature()])
    review()
    wait(1000)
    expect(sheet()).toHaveTextContent('3 more below. Scroll to the end to sign.')
    expect(button('Sign message')).toBeDisabled()

    scroll(200)
    expect(sheet()).toHaveTextContent('1 more below.')
    scroll(300)
    expect(sheet()).not.toHaveTextContent('more below')
    expect(button('Sign message')).toBeEnabled()

    scroll(0)
    expect(button('Sign message')).toBeEnabled()
  })
})

describe('results', () => {
  const approve = (...results: AppRequest[]) => {
    const update = show([results[0].kind === 'payment' ? mockPayment() : mockSignature()])
    review()
    settle()
    fireEvent.click(button(/^(Pay|Sign)/))
    update(results)
  }

  it('are announced', () => {
    approve(mockPayment({ phase: 'paid' }))
    expect(within(sheet()).getByRole('status')).toHaveTextContent('Paid 250 sats')
  })

  it('warn if the app may have stopped waiting', () => {
    const update = show([mockPayment({ expiresAt: Date.now() + 10_000 })])
    review()
    settle()
    fireEvent.click(button('Pay 250 sats'))
    wait(10_000)
    expect(sheet()).toHaveTextContent('Paying 250 sats…')
    update([mockPayment({ phase: 'paid', expiresAt: Date.now() - 500 })])
    expect(sheet()).toHaveTextContent('If it asks again, check your payments first.')
  })

  it('never offer a second attempt for a payment nobody knows about', () => {
    approve(mockPayment({ phase: 'unknown' }))
    expect(sheet()).toHaveTextContent("We don't know yet if this was sent")
    expect(sheet()).toHaveTextContent('Do not pay again. We are checking your payments.')
    expect(within(sheet()).getAllByRole('button')).toEqual([button('See payments'), button('Close')])

    fireEvent.click(button('See payments'))
    expect(setOption).toHaveBeenCalledWith(SettingsOptions.ConnectedApps)
    expect(navigate).toHaveBeenCalledWith(Pages.Settings)
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })

  it('open the payments without another entry for Back if the user is there already', () => {
    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate, screen: Pages.Settings }}>
        <OptionsContext.Provider
          value={{ ...mockOptionsContextValue, option: SettingsOptions.ConnectedApps, setOption }}
        >
          <ConnectContext.Provider
            value={{ ...mockConnectContextValue, requests: [mockPayment({ phase: 'unknown' })] }}
          >
            <AppRequests />
          </ConnectContext.Provider>
        </OptionsContext.Provider>
      </NavigationContext.Provider>,
    )
    review()
    fireEvent.click(button('See payments'))
    expect(closedSheet()).toBeNull()
    expect(setOption).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('treat an approved payment that vanished or ended without a result as unknown', () => {
    const update = show([mockPayment()])
    review()
    settle()
    fireEvent.click(button('Pay 250 sats'))
    for (const requests of [[], [mockPayment({ phase: 'ended' })]]) {
      update(requests)
      expect(sheet()).toHaveTextContent("We don't know yet if this was sent")
      expect(sheet()).not.toHaveTextContent('Nothing was sent')
    }
  })

  it('do not claim that nothing was signed when an approved signature vanished', () => {
    const update = show([mockSignature()])
    review()
    settle()
    fireEvent.click(button('Sign message'))
    update([])
    expect(sheet()).toHaveTextContent('This request has ended')
    expect(sheet()).not.toHaveTextContent('Nothing was signed')
    expect(within(sheet()).getAllByRole('button')).toEqual([button('Close')])
  })

  it('say when nothing was sent or signed', () => {
    approve(mockPayment({ phase: 'not-sent' }))
    expect(sheet()).toHaveTextContent('Nothing was sent')
    expect(within(sheet()).getAllByRole('button')).toEqual([button('Close')])
  })

  it('wait in the bar if the sheet was closed before', () => {
    const update = show([mockPayment()])
    review()
    settle()
    fireEvent.click(button('Pay 250 sats'))
    fireEvent.click(button('Close'))
    expect(closedSheet()).toBeNull()

    update([mockPayment({ phase: 'unknown' })])
    expect(screen.getByRole('status')).toHaveTextContent("We don't know yet if this was sent")
    expect(dismiss).not.toHaveBeenCalled()
    review()
    fireEvent.click(button('Close'))
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })

  it('do not speak of a payment in the bar when it was a signature', () => {
    show([mockSignature({ phase: 'unknown' })])
    expect(screen.getByRole('status')).toHaveTextContent(/^This request has endedReview$/)
  })

  it('stay away after a decline', () => {
    const update = show([mockPayment()])
    review()
    fireEvent.click(button('Decline'))
    update([mockPayment({ phase: 'not-sent' })])
    expect(closedSheet()).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(dismiss.mock.calls).toEqual([['payment-1']])
  })
})
