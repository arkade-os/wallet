import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SingleKey } from '@arkade-os/sdk'
import { generateSecretKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownedInboxes } from '../../../lib/contactOwner'
import { createContactSession } from '../../../lib/contactRequests'
import { nostrRelayUrls } from '../../../lib/nostr'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { ContactDiscovery } from '../../../screens/Settings/ContactDiscovery'
import { LNURL_DOMAIN, namedAddress, namelessAddress } from '../../lib/receive/fakeLnurlServer'
import { mockConfigContextValue, mockWalletContextValue } from '../mocks'

const api = 'https://receiver.test'
const identity = SingleKey.fromRandomBytes()
const http = vi.fn<typeof fetch>()
const alex = { ...namedAddress('alex'), contactRequests: null }
const own = () => createContactSession(generateSecretKey(), 'regtest')
const inbox = (session: ReturnType<typeof own>) => ({
  version: 1,
  network: session.network,
  pubkey: session.pubkey,
  relays: nostrRelayUrls,
})

beforeEach(() => {
  vi.stubEnv('VITE_LNURL_SERVER', api)
  vi.stubEnv('VITE_LNURL_DOMAIN', LNURL_DOMAIN)
  vi.stubGlobal('fetch', http.mockReset())
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const page = (session: ReturnType<typeof own>, onChange = vi.fn()) => (
  <ConfigContext.Provider
    value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, lnurlPrimary: 'alex' } }}
  >
    <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: { identity } } as never}>
      <ContactDiscovery session={session} onChange={onChange} />
    </WalletContext.Provider>
  </ConfigContext.Provider>
)

describe('Lightning address request settings', () => {
  it('only offers active named addresses on this domain with explicit server support', async () => {
    const session = own()
    http.mockResolvedValueOnce(
      Response.json([
        { ...namelessAddress(), contactRequests: null },
        namedAddress('older-server'),
        { ...alex, domain: 'other.test' },
        { ...alex, username: 'other' },
        { ...alex, status: 'revoked' },
        { ...alex, lightningAddress: 'alex@other.test' },
        alex,
      ]),
    )
    const rows = await ownedInboxes(identity, session, session.signal)
    expect(rows.map(({ address, status }) => [address, status])).toEqual([['alex@lnurl.test', 'off']])
    expect(http).toHaveBeenCalledOnce()
    expect(http.mock.calls[0][0]).toBe(api + '/lnurl/address')
  })

  it('waits for consent, publishes only to the selected alias and can unpublish it', async () => {
    const session = own()
    const other = { ...namedAddress('coffee'), contactRequests: null }
    const published = { contactRequests: inbox(session) }
    http
      .mockResolvedValueOnce(Response.json([other, alex]))
      .mockResolvedValueOnce(Response.json(published))
      .mockResolvedValueOnce(Response.json([{ ...other, ...published }, alex]))
      .mockResolvedValueOnce(Response.json({ contactRequests: null }))
      .mockResolvedValueOnce(Response.json([other, alex]))
    const change = vi.fn()
    render(page(session, change))
    const select = await screen.findByRole('combobox')
    expect(select).toHaveValue('alex@lnurl.test')
    expect(screen.getByText(/public inbox key/)).toBeInTheDocument()
    fireEvent.change(select, { target: { value: 'coffee@lnurl.test' } })
    expect(http).toHaveBeenCalledOnce()
    expect(change).toHaveBeenLastCalledWith(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Enable requests' }))
    const disable = await screen.findByRole('button', { name: 'Disable requests' })
    await waitFor(() => expect(change).toHaveBeenLastCalledWith('coffee@lnurl.test'))
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    fireEvent.click(disable)
    await screen.findByRole('combobox')
    await waitFor(() => expect(change).toHaveBeenLastCalledWith(undefined))
    for (const [url, options] of http.mock.calls) {
      expect(options?.redirect).toBe('error')
      expect(new Headers(options?.headers).has('Authorization')).toBe(true)
      if (options?.method === 'POST') expect(url).toBe(api + '/lnurl/address/coffee/contact-requests')
    }
    const bodies = http.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies).toEqual([
      { domain: LNURL_DOMAIN, ...published },
      { domain: LNURL_DOMAIN, contactRequests: null },
    ])
  })

  it('allows removal of an unknown key without adopting it or overwriting it', async () => {
    const session = own()
    http.mockResolvedValueOnce(Response.json([{ ...alex, contactRequests: inbox(own()) }]))
    const change = vi.fn()
    render(page(session, change))
    expect(await screen.findByRole('button', { name: 'Disable requests' })).toBeEnabled()
    expect(screen.getByText(/another inbox/)).toBeInTheDocument()
    expect(change).toHaveBeenLastCalledWith(undefined)
    expect(http).toHaveBeenCalledOnce()
  })

  it('refuses an unexpected acknowledgement and refreshes the setting on retry', async () => {
    const session = own()
    http
      .mockResolvedValueOnce(Response.json([alex]))
      .mockResolvedValueOnce(Response.json({ contactRequests: { ...inbox(session), network: 'bitcoin' } }))
      .mockResolvedValueOnce(Response.json([alex]))
    const change = vi.fn()
    render(page(session, change))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable requests' }))
    await screen.findByRole('alert')
    expect(change).toHaveBeenLastCalledWith(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('button', { name: 'Enable requests' })
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('drops a late reply on lock while publication is in flight', async () => {
    const session = own()
    let reply!: (result: Response) => void
    http
      .mockResolvedValueOnce(Response.json([alex]))
      .mockImplementationOnce(() => new Promise((resolve) => (reply = resolve)))
    const change = vi.fn()
    render(page(session, change))
    fireEvent.click(await screen.findByRole('button', { name: 'Enable requests' }))
    await waitFor(() => expect(http).toHaveBeenCalledTimes(2))
    await act(async () => {
      session.close()
      reply(Response.json({ contactRequests: inbox(session) }))
    })
    expect(http.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(http).toHaveBeenCalledTimes(2)
    expect(change).toHaveBeenLastCalledWith(undefined)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
