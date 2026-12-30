import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { generateSecretKey, type Event } from 'nostr-tools/pure'
import { contactAddress, contactPaymentClient, discoverInbox, matchingInbox } from '../../lib/contactDiscovery'
import {
  blockedPrefix,
  createContactSession,
  decision,
  declineRequest,
  linkInbox,
  payLnurlRequest,
  payRequest,
  RequestHistoryError,
  RequestUnavailableError,
} from '../../lib/contactRequests'
import { readContacts, saveContact } from '../../lib/contacts'
import { trackContactPayment } from '../../lib/contactLock'
import { clearStorage } from '../../lib/storage'
import * as nostr from '../../lib/nostr'

const alice = 'alice@pay.example'
const bob = 'bob@pay.example'
const network = 'mutinynet'
const http = vi.fn<typeof fetch>()
const a = createContactSession(generateSecretKey(), network)
const b = createContactSession(generateSecretKey(), network)
const recipient = { address: bob, key: b.pubkey }
const inbox = (pubkey: string) => ({
  version: 1,
  network,
  pubkey,
  relays: [nostr.nostrRelayUrls[0], 'wss://untrusted.example'],
})
const response = (address: string, key: string) => ({
  tag: 'payRequest',
  minSendable: 1,
  maxSendable: 10000000,
  callback: 'https://pay.example/.well-known/lnurlp/' + address.split('@')[0] + '/callback',
  metadata: JSON.stringify([['text/identifier', address]]),
  contactRequests: inbox(key),
  payerData: { identifier: { mandatory: false } },
})
const envelope = () => a.encode(alice, recipient, 1000, 'Lunch')
const receive = (event: Event) => b.decode(event, 'ark', readContacts(), bob)
const deliver = () => receive(envelope())!

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('navigator', { locks: { request: async (_: string, fn: () => void) => fn() } })
  vi.stubGlobal(
    'fetch',
    http.mockReset().mockImplementation(async (url) => {
      if (String(url).endsWith('/alice')) return Response.json(response(alice, a.pubkey))
      if (String(url).endsWith('/bob')) return Response.json(response(bob, b.pubkey))
      throw new Error('Unexpected request')
    }),
  )
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('discovers a saved unified address without discarding it and publishes only to a shared relay', async () => {
  const unified = 'bitcoin:?lightning=bob%40pay.example'
  expect(contactAddress(unified)).toBe(bob)
  expect(await saveContact(unified, 'Bob')).toBe(true)
  expect(await linkInbox(a, alice, readContacts()[0], a.signal)).toBe(true)
  const [saved] = readContacts()
  expect(saved).toMatchObject({ address: unified, requestKey: b.pubkey })
  const publish = vi.fn().mockResolvedValue('ok')
  const ensureRelay = vi.fn().mockResolvedValue({ publish })
  vi.spyOn(nostr, 'sharedNostrPool').mockReturnValue({ ensureRelay } as unknown as ReturnType<
    typeof nostr.sharedNostrPool
  >)
  http.mockClear()
  const first = a.publish(alice, recipient, 1000, 'Lunch', saved.requestGrant!)
  expect(await a.publish(alice, recipient, 1000, 'Again', saved.requestGrant!)).toBe(false)
  expect(await first).toBe(true)
  expect(http).toHaveBeenCalledTimes(2)
  expect(publish).toHaveBeenCalledOnce()
  expect(ensureRelay.mock.calls.map(([url]) => url)).toEqual([nostr.nostrRelayUrls[0]])
  const event = publish.mock.calls[0][0]
  expect(event.content).not.toContain(alice)
  expect(b.decode(event, 'ark', [], bob)).toMatchObject({ from: { address: alice }, amount: 1000 })
  expect(b.decode(event, 'ark', [])).toBeUndefined()
  expect(b.decode(event, 'ark', [], 'mallory@pay.example')).toBeUndefined()
})

it('requires local acceptance and fresh bindings before signing and refuses a repeat submission', async () => {
  const request = deliver()
  const send = vi.fn().mockResolvedValue('funded')
  expect(http).not.toHaveBeenCalled()
  await expect(payLnurlRequest(request, b, send)).rejects.toThrow(RequestUnavailableError)
  expect(await linkInbox(b, bob, request, b.signal)).toBe(true)
  http.mockResolvedValueOnce(Response.json(response(alice, b.pubkey)))
  await expect(payLnurlRequest(request, b, send)).rejects.toThrow(RequestUnavailableError)
  await expect(payLnurlRequest(request, b, send, () => false)).rejects.toThrow(RequestUnavailableError)
  expect(decision(request)).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
  await expect(payLnurlRequest(request, b, send)).resolves.toBe('funded')
  expect(decision(request)).toBe('submitted')
  expect(decision(request, (txid) => txid === 'elsewhere')).toBe('submitted')
  expect(decision(request, (txid) => txid === 'funded')).toBe('paid')
  await expect(payLnurlRequest(request, b, send)).rejects.toThrow(RequestUnavailableError)
  await expect(payRequest(request, b, {} as never, {} as never)).rejects.toThrow(RequestUnavailableError)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each(['first payment', 'wallet reset', 'storage clear'])('checks a queued first block across %s', async (action) => {
  const request = deliver()
  let release!: () => void
  const ready = new Promise<void>((resolve) => (release = resolve))
  const lock = vi.fn((name: string, run: () => void) => (name === 'wallet.contacts' ? run() : ready.then(run)))
  vi.stubGlobal('navigator', { locks: { request: lock } })
  expect(localStorage.getItem('wallet.contactGeneration')).toBeNull()
  const pending = declineRequest(request, b, true)
  await vi.waitFor(() => expect(lock).toHaveBeenCalledWith('contacts.requests.v1.' + b.pubkey, expect.any(Function)))
  if (action === 'wallet reset') await clearStorage()
  else if (action === 'storage clear') localStorage.clear()
  else expect((await trackContactPayment())?.()).toBe(true)
  release()
  if (action === 'first payment') {
    await pending
    expect(decision(request)).toBe('declined')
    expect(receive(envelope())).toBeUndefined()
  } else {
    await expect(pending).rejects.toBeInstanceOf(RequestUnavailableError)
    expect(decision(request)).toBeUndefined()
    expect(receive(envelope())).toBeDefined()
  }
})

it.each([blockedPrefix, 'contacts.requests.v1.'])('keeps blocking retryable if writing %s fails', async (prefix) => {
  const request = deliver()
  const set = Storage.prototype.setItem
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith(prefix)) throw new Error('Storage full')
    set.call(this, key, value)
  })
  await expect(declineRequest(request, b, true)).rejects.toBeInstanceOf(RequestHistoryError)
  write.mockRestore()
  expect(decision(request)).toBeUndefined()
  expect(receive(envelope())).toBeDefined()
  await declineRequest(request, b, true)
  expect(decision(request)).toBe('declined')
  expect(receive(envelope())).toBeUndefined()
})

it('cannot decode or accept a first request when the block list becomes unreadable', async () => {
  const request = deliver()
  const get = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    if (key.startsWith(blockedPrefix)) throw new Error('Unavailable')
    return get.call(this, key)
  })
  expect(receive(envelope())).toBeUndefined()
  expect(await linkInbox(b, bob, request, b.signal)).toBe(false)
  await expect(declineRequest(request, b, true)).rejects.toBeInstanceOf(RequestHistoryError)
  expect(decision(request)).toBeUndefined()
  expect(http).not.toHaveBeenCalled()
})

it('keeps untrusted messages separate and blocks a sender without a network lookup', async () => {
  const first = deliver()
  await declineRequest(first, b)
  expect(decision(first)).toBe('declined')
  await declineRequest(deliver(), b, true)
  await expect(declineRequest(first, b, true)).rejects.toBeInstanceOf(RequestUnavailableError)
  expect(receive(envelope())).toBeUndefined()
  expect(http).not.toHaveBeenCalled()
  expect(readContacts()).toEqual([])
})

it('never promotes changed keys, revoked contacts or late lookups to an approved request', async () => {
  const request = deliver()
  const stranger = createContactSession(generateSecretKey(), network)
  http
    .mockResolvedValueOnce(Response.json(response(bob, b.pubkey)))
    .mockResolvedValueOnce(Response.json(response(alice, stranger.pubkey)))
  expect(await linkInbox(b, bob, request, b.signal)).toBe(false)
  const pending = linkInbox(b, bob, request, b.signal)
  await saveContact(alice, 'Alice')
  expect(await pending).toBe(false)
  expect(readContacts()[0].requestKey).toBeUndefined()
  expect(receive(envelope())).toBeUndefined()
})

it('keeps payment available separately from unsupported contact metadata and refuses mismatches', async () => {
  for (const extra of [
    { contactRequests: undefined },
    { metadata: '[]' },
    { callback: 'https://other.example/callback' },
    { contactRequests: inbox('ff'.repeat(32)) },
    { contactRequests: { ...inbox(a.pubkey), network: 'bitcoin' } },
  ]) {
    http.mockResolvedValueOnce(Response.json({ ...response(alice, a.pubkey), ...extra }))
    expect(await discoverInbox(alice, network, b.signal)).toBeUndefined()
  }
  expect(matchingInbox({ ...inbox(a.pubkey), relays: ['wss://unknown.example'] }, network)).toBeUndefined()
  expect(await discoverInbox('..@pay.example', network, b.signal)).toBeUndefined()
  expect(http).toHaveBeenCalledTimes(5)
})

it('shares a return address only for the chosen quote, with matching keys and an explicit offer', async () => {
  const request = deliver()
  const client = contactPaymentClient(request, network, bob)
  const pay = await client.resolve(alice)
  const opts = { amountSat: 1000 }
  await expect(client.requestInvoice({ ...pay, payerData: undefined } as typeof pay, opts)).rejects.toThrow()
  await expect(client.requestInvoice({ ...pay, callback: 'https://other.example/pay' }, opts)).rejects.toThrow()
  expect(http).toHaveBeenCalledTimes(1)
  for (const identifier of [bob, undefined]) {
    http.mockResolvedValueOnce(Response.json({ status: 'ERROR', reason: 'No quote' }))
    await expect(contactPaymentClient(request, network, identifier).requestInvoice(pay, opts)).rejects.toThrow()
    const [url, init] = http.mock.calls.at(-1)!
    expect(new URL(String(url)).searchParams.get('payerdata')).toBe(identifier ? JSON.stringify({ identifier }) : null)
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
  }
})
