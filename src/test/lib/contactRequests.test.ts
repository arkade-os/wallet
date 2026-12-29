import { afterEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { ArkAddress, networks, SendDeadlineExceededError, ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { CONTACTS_KEY, REQUEST_KEY_PREFIX, forgetContact, readContacts, saveContact } from '../../lib/contacts'
import * as nostr from '../../lib/nostr'
import { clearStorage } from '../../lib/storage'
import { trackContactPayment } from '../../lib/contactLock'
import {
  createContactSession,
  declineRequest,
  decision,
  payRequest,
  parseContactCode,
  requestCode,
  RequestChangeError,
  RequestHistoryError,
  RequestUnavailableError,
  validRequest,
} from '../../lib/contactRequests'

const operator = hex.decode(getPublicKey(generateSecretKey()))
const limits = { dust: 333n, vtxoMinAmount: 1n, vtxoMaxAmount: -1n }
const address = (signer = operator) =>
  new ArkAddress(signer, hex.decode(getPublicKey(generateSecretKey())), networks.regtest.hrp).encode()
function person() {
  const session = createContactSession(generateSecretKey(), 'regtest')
  const peer = { address: address(), key: session.pubkey }
  const contact = { address: peer.address, requestKey: peer.key, name: 'Pat', sendCount: 0, lastSentAt: 0 }
  return { session, peer, contact }
}

async function payment(amount = 600) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('navigator', { locks: { request: async (_: string, fn: () => void) => fn() } })
  const sender = person()
  const { session, peer } = person()
  await saveContact(sender.peer.address, 'Alex', undefined, sender.peer.key)
  const event = sender.session.encode(sender.peer.address, peer, amount, 'Coffee')
  const request = session.decode(event, peer.address, readContacts())!
  const wallet = {
    getAddress: vi.fn().mockResolvedValue(peer.address),
    getSpendableVtxos: vi.fn().mockResolvedValue([{ value: 1000 }]),
    send: vi.fn().mockResolvedValue('txid'),
  }
  const pay = () => payRequest(request, session, wallet, limits)
  return { request, wallet, session, pay }
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('contact requests', () => {
  it('only accepts a matching contact code on this network and operator', () => {
    const a = person(),
      b = person()
    const parse = (text: string) => parseContactCode(text, a.peer, 'regtest')
    const code = requestCode(b.peer, 'regtest')
    expect(parse(code)).toEqual(b.peer)
    expect(parse(requestCode(a.peer, 'regtest'))).toBeUndefined()
    expect(parse(requestCode(b.peer, 'mutinynet'))).toBeUndefined()
    expect(parse(code + ':extra')).toBeUndefined()
    expect(parse(requestCode({ ...b.peer, key: '00'.repeat(32) }, 'regtest'))).toBeUndefined()
    expect(
      parse(requestCode({ ...b.peer, address: address(hex.decode(getPublicKey(generateSecretKey()))) }, 'regtest')),
    ).toBeUndefined()
  })
  it('ignores malformed request keys without losing the saved address or name', async () => {
    const { contact } = person()
    for (const requestKey of ['no-key', 'zz'.repeat(32), [contact.requestKey], null]) {
      localStorage.setItem(CONTACTS_KEY, JSON.stringify([{ ...contact, requestKey }]))
      localStorage.setItem(REQUEST_KEY_PREFIX + contact.address, JSON.stringify(requestKey))
      const [saved] = readContacts()
      expect(saved).toMatchObject({ name: contact.name, address: contact.address })
      expect(saved.requestKey).toBeUndefined()
    }
    expect(await saveContact(contact.address, 'Pat', undefined, 'no-key')).toBe(false)
  })

  it('limits publication per recipient in the unlocked session, including concurrent attempts', async () => {
    vi.useFakeTimers()
    const { peer, session } = person()
    const one = person().peer
    const two = person().peer
    await saveContact(one.address, 'Alex', undefined, one.key)
    await saveContact(two.address, 'Sam', undefined, two.key)
    const grant = (address: string) => readContacts().find((c) => c.address === address)!.requestGrant!
    const publish = vi.fn().mockResolvedValue('ok')
    vi.spyOn(nostr, 'sharedNostrPool').mockReturnValue({
      ensureRelay: async () => ({ publish }),
    } as unknown as ReturnType<typeof nostr.sharedNostrPool>)
    const ask = () => session.publish(peer.address, one, 600, 'Coffee', grant(one.address))
    const first = ask()
    await expect(ask()).resolves.toBe(false)
    await expect(first).resolves.toBe(true)
    const sent = publish.mock.calls.length
    expect(sent).toBeGreaterThan(0)
    await expect(session.publish(peer.address, two, 600, 'Coffee', grant(two.address))).resolves.toBe(true)
    expect(publish).toHaveBeenCalledTimes(sent * 2)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(ask()).resolves.toBe(true)
    expect(publish).toHaveBeenCalledTimes(sent * 3)
    await vi.advanceTimersByTimeAsync(10_000)
    publish.mockRejectedValue(new Error('No acknowledgement'))
    await expect(ask()).rejects.toThrow()
    await expect(ask()).resolves.toBe(false)
    expect(publish).toHaveBeenCalledTimes(sent * 4)
    session.close()
    await expect(ask()).rejects.toThrow()
  })

  it.each(['revoke', 'reverify', 'rename'])(
    'checks the reviewed permission after a relay connects: %s',
    async (edit) => {
      const { request, session } = await payment()
      const { address, key } = request.from
      const grant = readContacts()[0].requestGrant!
      const publish = vi.fn().mockResolvedValue('ok')
      let connect!: () => void
      const ready = new Promise<void>((resolve) => (connect = resolve))
      vi.spyOn(nostr, 'sharedNostrPool').mockReturnValue({
        ensureRelay: () => ready.then(() => ({ publish })),
      } as unknown as ReturnType<typeof nostr.sharedNostrPool>)
      const pending = session.publish(request.to.address, request.from, 600, 'Coffee', grant)
      if (edit === 'rename') {
        expect(await saveContact(address, 'Sam', address)).toBe(true)
        connect()
        await expect(pending).resolves.toBe(true)
        expect(publish).toHaveBeenCalled()
      } else {
        expect(await saveContact(address, 'Alex', address, null)).toBe(true)
        if (edit === 'reverify') expect(await saveContact(address, 'Alex', address, key)).toBe(true)
        connect()
        await expect(pending).rejects.toThrow()
        expect(publish).not.toHaveBeenCalled()
      }
    },
  )

  it('waits for the revoking tab’s revision before handing a request to the relay', async () => {
    const { request, session } = await payment()
    const { address } = request.from
    const grant = readContacts()[0].requestGrant!
    const snapshot = () => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)!]))
    const before = snapshot()
    expect(await saveContact(address, 'Alex', address, null)).toBe(true)
    const after = snapshot()
    const restore = (snapshot: Record<string, string>) => {
      localStorage.clear()
      for (const [k, v] of Object.entries(snapshot)) localStorage.setItem(k, v)
    }
    restore(before)
    const publish = vi.fn().mockResolvedValue('ok')
    vi.spyOn(nostr, 'sharedNostrPool').mockReturnValue({
      ensureRelay: async () => ({ publish }),
    } as unknown as ReturnType<typeof nostr.sharedNostrPool>)
    const listen = vi.spyOn(window, 'addEventListener')
    const pending = session.publish(request.to.address, request.from, 600, 'Coffee', grant)
    await vi.waitFor(() => expect(listen).toHaveBeenCalledWith('storage', expect.any(Function)))
    restore(after)
    window.dispatchEvent(new StorageEvent('storage', { key: 'contacts.revision' }))
    await expect(pending).rejects.toThrow()
    expect(publish).not.toHaveBeenCalled()
    expect(localStorage.getItem('contacts.revision')).toBe(after['contacts.revision'])
  })

  it('never restores consent from an address book snapshot saved by a stale tab', async () => {
    const { request, wallet, pay } = await payment()
    const stale = readContacts()
    expect(stale[0].requestKey).toBe(request.from.key)
    expect(localStorage.getItem(CONTACTS_KEY)).not.toContain(request.from.key)
    expect(await saveContact(request.from.address, 'Alex', request.from.address, null)).toBe(true)
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([...stale, person().contact]))
    expect(readContacts().every((c) => c.requestKey === undefined)).toBe(true)
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('retains the request key on rename but drops it on address change', async () => {
    const { peer } = person()
    expect(await saveContact(peer.address, 'Pat', undefined, peer.key)).toBe(true)
    expect(await saveContact(peer.address, 'Sam')).toBe(true)
    expect(readContacts()[0]).toMatchObject({ name: 'Sam', requestKey: peer.key })
    expect(await saveContact(peer.address, 'Alex', peer.address)).toBe(true)
    expect(readContacts()[0].requestKey).toBe(peer.key)
    expect(await saveContact(address(), 'Sam', undefined, peer.key)).toBe(false)
    expect(await saveContact(peer.address, 'Alex', peer.address, null)).toBe(true)
    expect(readContacts()[0]).toMatchObject({ name: 'Alex', address: peer.address })
    expect(readContacts()[0].requestKey).toBeUndefined()
    expect(await saveContact(peer.address, 'Alex', peer.address, peer.key)).toBe(true)
    expect(await saveContact(address(), 'Alex', peer.address)).toBe(true)
    expect(readContacts()[0].requestKey).toBeUndefined()
    expect(await saveContact(peer.address, 'Pat')).toBe(true)
    expect(readContacts().every((c) => c.requestKey === undefined)).toBe(true)
  })
  it('opens signed encrypted requests only for both pinned addresses and the intended wallet', () => {
    const a = person(),
      b = person(),
      c = person()
    const event = a.session.encode(a.peer.address, b.peer, 1250, 'Lunch')
    for (const text of ['Lunch', a.peer.address, b.peer.address, a.peer.key])
      expect(JSON.stringify(event)).not.toContain(text)
    const decode = () => b.session.decode(event, b.peer.address, [a.contact])
    expect(decode()).toMatchObject({ from: a.peer, to: b.peer, amount: 1250, note: 'Lunch' })
    expect(decode()?.id).toBe(decode()?.id)
    expect(b.session.decode(event, b.peer.address, [])).toBeUndefined()
    expect(b.session.decode(event, b.peer.address, [{ ...a.contact, address: c.peer.address }])).toBeUndefined()
    expect(b.session.decode(event, c.peer.address, [a.contact])).toBeUndefined()
    expect(c.session.decode(event, b.peer.address, [a.contact])).toBeUndefined()
    expect(b.session.decode({ ...event, sig: '00'.repeat(64) }, b.peer.address, [a.contact])).toBeUndefined()
    b.session.close()
    expect(decode()).toBeUndefined()
    expect(() => b.session.encode(b.peer.address, a.peer, 1, '')).toThrow()
  })
  it('rejects invalid amounts, deceptive notes and expired requests', () => {
    for (const amount of [0, -5, 1.5, NaN, Number.MAX_SAFE_INTEGER]) expect(validRequest(amount, '')).toBe(false)
    for (const note of ['a'.repeat(121), 'bad\nnote', 'bidi\u202e']) expect(validRequest(100, note)).toBe(false)
    vi.useFakeTimers()
    const a = person(),
      b = person()
    const event = a.session.encode(a.peer.address, b.peer, 1250, '')
    vi.setSystemTime(Date.now() + 7 * 86400000)
    expect(b.session.decode(event, b.peer.address, [a.contact])).toBeUndefined()
  })
  it('persists declines and refuses a different session or removed sender at signing', async () => {
    const { request, session, wallet, pay } = await payment()
    await expect(payRequest(request, person().session, wallet, limits)).rejects.toThrow()
    await declineRequest(request, session)
    await expect(pay()).rejects.toThrow()
    expect(decision(request)).toBe('declined')
    expect(JSON.stringify(localStorage)).not.toContain('Coffee')
    const next = await payment()
    await forgetContact(next.request.from.address)
    await expect(next.pay()).rejects.toThrow()
    expect(next.wallet.send).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('drops a first decline that waited through reset and pairing with the same contact again', async () => {
    const { request, session } = await payment()
    expect(localStorage.getItem('wallet.contactGeneration')).toBeNull()
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    vi.stubGlobal('navigator', {
      locks: { request: (name: string, run: () => void) => (name === 'wallet.contacts' ? run() : ready.then(run)) },
    })
    const pending = declineRequest(request, session)
    await clearStorage()
    expect(await saveContact(request.from.address, 'Alex', undefined, request.from.key)).toBe(true)
    release()
    await expect(pending).rejects.toBeInstanceOf(RequestUnavailableError)
    expect(decision(request)).toBeUndefined()
    await declineRequest(request, session)
    expect(decision(request)).toBe('declined')
  })

  it('rejects request decisions without Web Locks before funding or recording a decision', async () => {
    const { request, wallet, pay, session } = await payment()
    vi.stubGlobal('navigator', {})
    await expect(pay()).rejects.toBeInstanceOf(RequestUnavailableError)
    await expect(declineRequest(request, session)).rejects.toBeInstanceOf(RequestUnavailableError)
    expect(decision(request)).toBeUndefined()
    expect(wallet.getSpendableVtxos).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('serializes the first generation for concurrent payments and invalidates both on reset', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    let tail = Promise.resolve()
    const request = vi.fn((_name: string, run: () => void) => (tail = tail.then(run)))
    vi.stubGlobal('navigator', { locks: { request } })
    const [one, two] = await Promise.all([trackContactPayment(), trackContactPayment()])
    expect(request).toHaveBeenCalledWith('wallet.contacts', expect.any(Function))
    expect(one?.()).toBe(true)
    expect(two?.()).toBe(true)
    await clearStorage()
    expect(one?.()).toBe(false)
    expect(two?.()).toBe(false)
  })

  it.each(['Web Locks', 'IndexedDB'])('tracks ordinary payments until reset without %s', async (missing) => {
    vi.stubGlobal(
      'navigator',
      missing === 'Web Locks' ? {} : { locks: { request: (_: string, run: () => void) => run() } },
    )
    vi.stubGlobal('indexedDB', missing === 'IndexedDB' ? undefined : new IDBFactory())
    const [one, two] = await Promise.all([trackContactPayment(), trackContactPayment()])
    expect(localStorage.getItem('wallet.contactGeneration')).toBeNull()
    expect(one?.()).toBe(true)
    expect(two?.()).toBe(true)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })
    expect(one?.()).toBe(false)
    await clearStorage()
    const next = await trackContactPayment()
    expect(one?.()).toBe(false)
    expect(two?.()).toBe(false)
    expect(next?.()).toBe(true)
    await clearStorage()
    expect(next?.()).toBe(false)
  })

  it('never overwrites a reset from a tab with a stale first read and no Web Locks', async () => {
    vi.stubGlobal('navigator', {})
    await clearStorage()
    const reset = localStorage.getItem('wallet.contactGeneration')
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValueOnce(null)
    const current = await trackContactPayment()
    expect(current?.()).toBe(false)
    expect(localStorage.getItem('wallet.contactGeneration')).toBe(reset)
  })

  it('discards late activity when storage is no longer readable', async () => {
    const current = (await trackContactPayment())!
    expect(current()).toBe(true)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })
    expect(current()).toBe(false)
  })

  it('discards a first contact edit and payment waiting across a reset', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    let release!: () => void
    const queued = new Promise<void>((resolve) => (release = resolve))
    let delay = true
    vi.stubGlobal('navigator', {
      locks: { request: (_: string, run: () => void) => (delay ? queued.then(run) : run()) },
    })
    const edit = saveContact('alex@pay.example', 'Alex')
    const tracker = trackContactPayment()
    delay = false
    await clearStorage()
    release()
    expect(await edit).toBe(false)
    expect((await tracker)?.()).toBe(false)
    expect(readContacts()).toEqual([])
  })

  it('refuses to decide a request without the shared revision database', async () => {
    const { request, wallet, pay, session } = await payment()
    vi.stubGlobal('indexedDB', undefined)
    await expect(pay()).rejects.toBeInstanceOf(RequestHistoryError)
    await expect(declineRequest(request, session)).rejects.toBeInstanceOf(RequestHistoryError)
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
  })

  it('distinguishes unreadable history from an attempted payment and never overwrites it', async () => {
    const { request, wallet, pay, session } = await payment()
    const key = 'contacts.requests.v1.' + request.to.key
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })
    expect(decision(request)).toBe('historyUnavailable')
    for (const invalid of ['{', '[]', 'null', JSON.stringify({ [request.id]: { state: 'unknown' } })]) {
      localStorage.setItem(key, invalid)
      expect(decision(request)).toBe('historyUnavailable')
      await expect(pay()).rejects.toThrow()
      await expect(declineRequest(request, session)).rejects.toThrow()
      expect(localStorage.getItem(key)).toBe(invalid)
    }
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('uses the operator output limits before reserving and allows a supported sub-dust payment', async () => {
    const { request, wallet, session } = await payment(1)
    const pay = (min: bigint, max: bigint) =>
      payRequest(request, session, wallet, { ...limits, vtxoMinAmount: min, vtxoMaxAmount: max })
    await expect(pay(2n, -1n)).rejects.toBeInstanceOf(RequestUnavailableError)
    await expect(pay(1n, 0n)).rejects.toBeInstanceOf(RequestUnavailableError)
    expect(wallet.getSpendableVtxos).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    await expect(pay(1n, -1n)).resolves.toBe('txid')
    expect(wallet.send).toHaveBeenCalledExactlyOnceWith({
      recipients: [{ address: request.from.address, amount: 1 }],
      validUntil: request.created + 7 * 86400,
      maxChangeFee: 0,
    })
  })

  it.each([
    [300, 1],
    [100, 100],
  ])('leaves a request retryable when %i sats cannot fund a %i-sat SDK send', async (balance, amount) => {
    const { request, wallet, session } = await payment(amount)
    const pay = () => payRequest(request, session, wallet, { ...limits, dust: 330n })
    wallet.getSpendableVtxos.mockResolvedValueOnce([{ value: balance }])
    await expect(pay()).rejects.toThrow('Insufficient funds')
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    wallet.getSpendableVtxos.mockResolvedValueOnce([{ value: 330 }])
    await expect(pay()).resolves.toBe('txid')
  })

  it('refuses amounts above the current operator maximum before reserving a request', async () => {
    const { request, wallet, session } = await payment()
    await expect(payRequest(request, session, wallet, { ...limits, vtxoMaxAmount: 599n })).rejects.toMatchObject({
      reason: 'send.amountAboveMax',
    })
    expect(decision(request)).toBeUndefined()
    expect(wallet.send).not.toHaveBeenCalled()
    await expect(payRequest(request, session, wallet, { ...limits, vtxoMaxAmount: 600n })).resolves.toBe('txid')
  })

  it('leaves a request reviewable if another tab spent the funds before signing', async () => {
    const { request, wallet, pay } = await payment()
    wallet.getSpendableVtxos.mockResolvedValueOnce([{ value: 500 }])
    await expect(pay()).rejects.toThrow()
    expect(wallet.getSpendableVtxos).toHaveBeenCalledWith({
      withRecoverable: false,
      genericallySpendableOnly: true,
      requireSynced: true,
    })
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    await expect(pay()).resolves.toBe('txid')
    expect(decision(request)).toBe('paid')
    expect(wallet.send).toHaveBeenCalledTimes(1)
  })

  it('keeps an asset-bearing request retryable until there are enough sats to return the assets', async () => {
    const { request, wallet, pay } = await payment()
    const assetCoin = { value: 700, assets: [{ assetId: 'asset', amount: 1n }] }
    wallet.getSpendableVtxos.mockResolvedValueOnce([assetCoin])
    await expect(pay()).rejects.toBeInstanceOf(RequestChangeError)
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    wallet.getSpendableVtxos.mockResolvedValueOnce([assetCoin, { value: 233 }])
    await expect(pay()).resolves.toBe('txid')
  })

  it('requires fee-free change and allows the SDK fallback to an exact pair of ordinary inputs', async () => {
    const { request, wallet, session } = await payment()
    const pay = () => payRequest(request, session, wallet, { ...limits, vtxoMinAmount: 333n })
    wallet.getSpendableVtxos.mockResolvedValueOnce([{ value: 650 }])
    await expect(pay()).rejects.toBeInstanceOf(RequestChangeError)
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    wallet.getSpendableVtxos.mockResolvedValueOnce([{ value: 410 }, { value: 210 }, { value: 190 }])
    await expect(pay()).resolves.toBe('txid')
    expect(wallet.send).toHaveBeenCalledWith(expect.objectContaining({ maxChangeFee: 0 }))
  })

  it('does not send if the local reservation cannot be saved', async () => {
    const { request, wallet, pay } = await payment()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable')
    })
    await expect(pay()).rejects.toBeInstanceOf(RequestHistoryError)
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
    await expect(pay()).resolves.toBe('txid')
  })

  it.each(['decline', 'pay'])('waits for a paid receipt from the preceding tab before %s', async (action) => {
    const { request, session, pay, wallet } = await payment()
    const previous = localStorage.getItem('contacts.revision')!
    await pay()
    const key = 'contacts.requests.v1.' + request.to.key
    const latest = localStorage.getItem(key)!
    const revision = localStorage.getItem('contacts.revision')!
    localStorage.removeItem(key)
    localStorage.setItem('contacts.revision', previous)
    const listen = vi.spyOn(window, 'addEventListener')
    const other = { ...request, id: 'another' }
    const pending = action === 'pay' ? pay() : declineRequest(other, session)
    await vi.waitFor(() => expect(listen).toHaveBeenCalledWith('storage', expect.any(Function)))
    expect(localStorage.getItem(key)).toBeNull()
    localStorage.setItem(key, latest)
    localStorage.setItem('contacts.revision', revision)
    window.dispatchEvent(new StorageEvent('storage', { key: 'contacts.revision' }))
    if (action === 'pay') await expect(pending).rejects.toBeInstanceOf(RequestUnavailableError)
    else {
      await pending
      expect(decision(other)).toBe('declined')
    }
    expect(wallet.send).toHaveBeenCalledOnce()
    expect(decision(request)).toBe('paid')
  })

  it('rechecks the session and address after asynchronous checks, before reserving', async () => {
    const { request, wallet, session, pay } = await payment()
    wallet.getAddress.mockResolvedValueOnce(address())
    await expect(pay()).rejects.toThrow()
    wallet.getAddress.mockImplementationOnce(async () => {
      session.close()
      return request.to.address
    })
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).not.toHaveBeenCalled()
    expect(decision(request)).toBeUndefined()
  })

  it('records a confirmed send even if another tab unlinks the contact during submission', async () => {
    const { request, wallet, pay } = await payment()
    wallet.send.mockImplementationOnce(async () => {
      expect(decision(request)).toBe('submitted')
      await saveContact(request.from.address, 'Alex', request.from.address, null)
      return 'paid-tx'
    })
    await expect(pay()).resolves.toBe('paid-tx')
    expect(decision(request)).toBe('paid')
    await saveContact(request.from.address, 'Alex', request.from.address, request.from.key)
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).toHaveBeenCalledExactlyOnceWith({
      recipients: [{ address: request.from.address, amount: 600 }],
      maxChangeFee: 0,
      validUntil: request.created + 7 * 86400,
    })
  })

  it('releases only definite SDK refusals before submission', async () => {
    const { request, wallet, pay } = await payment()
    for (const error of [
      new SendDeadlineExceededError(request.created + 7 * 86400),
      Object.assign(new Error(), { name: 'VtxoReservedError' }),
    ]) {
      wallet.send.mockRejectedValueOnce(error)
      await expect(pay()).rejects.toBe(error)
      expect(decision(request)).toBeUndefined()
    }
    await expect(pay()).resolves.toBe('txid')
  })

  it('releases the scoped service worker deadline refusal but not the same text in a generic error', async () => {
    const { request, wallet, session } = await payment()
    const bus = new EventTarget()
    Object.assign(navigator, { serviceWorker: bus })
    let refused = true
    const worker = {
      postMessage({ id, tag }: { id: string; tag: string }) {
        const validUntil = request.created + 7 * 86400
        const error = new Error(new SendDeadlineExceededError(validUntil).toString())
        const type = refused ? 'SEND_DEADLINE_EXCEEDED' : 'ERROR'
        const data = { id, tag, type, error, payload: { validUntil } }
        bus.dispatchEvent(Object.assign(new Event('message'), { source: worker, data }))
      },
    }
    // Keep the installed SDK's send, scoping, retry and response handling intact.
    const proxy: ServiceWorkerWallet = Object.assign(Object.create(ServiceWorkerWallet.prototype), {
      messageTag: 'test',
      messageTimeouts: {},
      walletRequestBinding: { scope: 'test', network: 'regtest' },
      serviceWorker: worker,
      getSpendableVtxos: wallet.getSpendableVtxos,
      getAddress: wallet.getAddress,
    })
    const pay = () => payRequest(request, session, proxy, limits)
    await expect(pay()).rejects.toBeInstanceOf(SendDeadlineExceededError)
    expect(decision(request)).toBeUndefined()
    refused = false
    await expect(pay()).rejects.toThrow('Send failed')
    expect(decision(request)).toBe('submitted')
  })

  it('does not recreate a cleared journal on a late success after reset', async () => {
    const { request, wallet, session, pay } = await payment()
    wallet.send.mockImplementationOnce(async () => {
      session.close()
      localStorage.clear()
      return 'paid-tx'
    })
    await expect(pay()).resolves.toBe('paid-tx')
    expect(decision(request)).toBeUndefined()
    expect(localStorage.length).toBe(0)
  })

  it('keeps the transaction ID and blocks resubmission when recording the receipt fails', async () => {
    const { request, wallet, pay } = await payment()
    wallet.send.mockImplementationOnce(async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('Storage unavailable')
      })
      return 'paid-tx'
    })
    await expect(pay()).resolves.toBe('paid-tx')
    expect(decision(request)).toBe('submitted')
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).toHaveBeenCalledOnce()
  })

  it('does not dispatch if the request changes while the worker is preparing to send', async () => {
    const { request, wallet, pay } = await payment()
    wallet.getAddress.mockImplementationOnce(async () => {
      await saveContact(request.from.address, 'Alex', request.from.address, null)
      return request.to.address
    })
    await expect(pay()).rejects.toThrow()
    expect(decision(request)).toBeUndefined()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('does not release an attempt without a transaction ID', async () => {
    const { request, wallet, pay } = await payment()
    wallet.send.mockResolvedValueOnce('')
    await expect(pay()).resolves.toBe('')
    expect(decision(request)).toBe('submitted')
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).toHaveBeenCalledOnce()
  })

  it.each(['Insufficient funds', 'Timed out'])(
    'keeps an ambiguous failure blocked even if the message is "%s"',
    async (message) => {
      const { request, wallet, pay } = await payment()
      wallet.send.mockRejectedValueOnce(new Error(message))
      await expect(pay()).rejects.toThrow(message)
      expect(decision(request)).toBe('submitted')
      await expect(pay()).rejects.toThrow()
      expect(wallet.send).toHaveBeenCalledOnce()
    },
  )
})
