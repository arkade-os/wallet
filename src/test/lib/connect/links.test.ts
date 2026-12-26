import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  browserLink,
  clearPendingLink,
  connectLink,
  onLateLink,
  pendingLink,
  takeLaunchLink,
} from '../../../lib/connect/links'

const KEY = 'ab'.repeat(32)
const PARAMS = '?relay=wss%3A%2F%2FRelay.example%2Fpath&name=Tom%20%26%20Co&nonce=0f'
const LINK = `arkade+walletauth://${KEY}${PARAMS}`
const WRAPPED = `web+arkade:${encodeURIComponent(LINK)}`
const NOTE = `web+arkade://arknote${'d5e23929'.repeat(8)}`

const isOpen = () => `${window.location.pathname}${window.location.search}${window.location.hash}`
const open = (url: string) => window.history.replaceState(null, '', url)

beforeEach(() => {
  sessionStorage.clear()
  open('/')
})

describe('connectLink', () => {
  it.each([
    ['raw', LINK],
    ['protocol', WRAPPED],
    ['protocol, percent-encoded', encodeURIComponent(WRAPPED)],
    ['page', `https://wallet.example/link?uri=${encodeURIComponent(WRAPPED)}`],
    ['page with a slash', `https://wallet.example/link/?uri=${encodeURIComponent(WRAPPED)}`],
    ['hash', `https://wallet.example/#${encodeURIComponent(WRAPPED)}`],
    ['hash, decoded once', `https://wallet.example/#${WRAPPED}`],
    ['hash, decoded twice', `https://wallet.example/#web+arkade:${LINK}`],
    ['white space', `\n  ${LINK}\t`],
    ['capitals', `Arkade+WalletAuth://${KEY.toUpperCase()}${PARAMS}`],
    ['capitals, protocol', WRAPPED.replace('web+arkade', 'WEB+Arkade')],
    ['capitals, page', `HTTPS://Wallet.example/link?uri=${encodeURIComponent(WRAPPED)}`],
  ])('finds the raw link: %s', (_form, text) => {
    expect(connectLink(text)).toBe(LINK)
  })

  it('finds a link for one named wallet', () => {
    const named = LINK.replace('walletauth', 'walletauth+mint1')
    expect(connectLink(named)).toBe(named)
    expect(connectLink(`web+arkade:${encodeURIComponent(named)}`)).toBe(named)
  })

  it.each([
    ['raw', LINK],
    ['protocol', WRAPPED],
    ['page', `https://wallet.example/link?uri=${encodeURIComponent(WRAPPED)}`],
    ['hash', `https://wallet.example/#${encodeURIComponent(WRAPPED)}`],
  ])('finds a link that was cut off anywhere: %s', (_form, text) => {
    const cuts = Array.from({ length: 60 }, (_, i) => text.slice(0, -1 - i))
    expect(cuts.filter((cut) => !LINK.startsWith(connectLink(cut) ?? 'nothing'))).toEqual([])
  })

  it.each([
    'web+arkade://connect?callback=https%3A%2F%2Farkade.trade%2Fback',
    'web+arkade:connect?callback=https%3A%2F%2Farkade.trade%2Fback',
    `web+arkade://send?request=${encodeURIComponent(LINK)}`,
    NOTE,
    `web+arkade://arkadecash1${'q'.repeat(60)}`,
    'bitcoin:bc1qexample?amount=0.001',
    `see ${LINK}`,
    'https://wallet.example/link',
    'https://wallet.example/link?uri=https%3A%2F%2Fexample.com',
    `https://wallet.example/other?uri=${encodeURIComponent(WRAPPED)}`,
    'web+arkade:%',
    '',
  ])('leaves other text alone: %s', (text) => {
    expect(connectLink(text)).toBeUndefined()
  })
})

describe('launch link', () => {
  it('still opens the wallet when the browser blocks session storage', () => {
    const storage = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage unavailable', 'SecurityError')
    })
    try {
      open(`/#${encodeURIComponent(WRAPPED)}`)
      takeLaunchLink()
      expect(isOpen()).toBe('/')
      expect(pendingLink()).toBe(LINK)
      clearPendingLink()
      expect(pendingLink()).toBeUndefined()
    } finally {
      storage.mockRestore()
    }
  })

  it.each([
    [`/link?uri=${encodeURIComponent(WRAPPED)}`, '/'],
    [`/link?uri=${encodeURIComponent(WRAPPED)}&dev=false`, '/?dev=false'],
    [`/?dev=true#${encodeURIComponent(WRAPPED)}`, '/?dev=true'],
  ])('leaves the URL and waits for the provider: %s', (url, rest) => {
    open(url)
    takeLaunchLink()

    expect(isOpen()).toBe(rest)
    expect(pendingLink()).toBe(LINK)
    expect(connectLink(browserLink())).toBe(LINK)
    expect(new URL(browserLink()).search).toBe('')
    clearPendingLink()
    expect(browserLink()).toBe(window.location.href)
    expect(pendingLink()).toBeUndefined()
  })

  it.each(['/?action=connect&callback=https%3A%2F%2Farkade.trade', `/#${NOTE}`, '/#arkadecash1voucher', '/#localhost'])(
    'leaves other launch URLs to their owners: %s',
    (url) => {
      open(url)
      takeLaunchLink()

      expect(isOpen()).toBe(url)
      expect(pendingLink()).toBeUndefined()
    },
  )
})

describe('late link', () => {
  const listener = vi.fn()
  let stop = () => {}

  beforeEach(() => {
    listener.mockReset()
    takeLaunchLink()
    stop = onLateLink(listener)
  })
  afterEach(() => stop())

  const changeHash = async (hash: string) => {
    const changed = new Promise((resolve) => window.addEventListener('hashchange', resolve, { once: true }))
    window.location.hash = hash
    await changed
  }

  it('is reported, leaves the URL and survives a reload like a launch link', async () => {
    await changeHash(encodeURIComponent(WRAPPED))

    expect(listener).toHaveBeenCalledExactlyOnceWith(LINK)
    expect(isOpen()).toBe('/')
    expect(pendingLink()).toBe(LINK)
  })

  it('is no step back for the navigation, even if that listens earlier than the provider', async () => {
    stop()
    const stepBack = vi.fn()
    window.addEventListener('popstate', stepBack)
    stop = onLateLink(listener)

    await changeHash(encodeURIComponent(WRAPPED))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(stepBack).not.toHaveBeenCalled()

    await changeHash('arkadecash1voucher')
    expect(stepBack).toHaveBeenCalledTimes(1)
    window.removeEventListener('popstate', stepBack)
  })

  it('is not the hash that the wallet empties, nor any other link', async () => {
    await changeHash('arkadecash1voucher')
    expect(isOpen()).toBe('/#arkadecash1voucher')
    await changeHash('')

    expect(listener).not.toHaveBeenCalled()
  })

  it('waits for the provider if nobody listens', async () => {
    stop()
    await changeHash(encodeURIComponent(WRAPPED))

    expect(listener).not.toHaveBeenCalled()
    expect(isOpen()).toBe('/')
    expect(pendingLink()).toBe(LINK)
  })
})
