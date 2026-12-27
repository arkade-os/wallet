import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress, networks, SendDeadlineExceededError } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { forgetContact, readContacts, saveContact } from '../../lib/contacts'
import {
  createContactSession,
  declineRequest,
  decision,
  payRequest,
  parseContactCode,
  requestCode,
  validRequest,
} from '../../lib/contactRequests'

const operator = hex.decode(getPublicKey(generateSecretKey()))
const address = (signer = operator) =>
  new ArkAddress(signer, hex.decode(getPublicKey(generateSecretKey())), networks.regtest.hrp).encode()
function person() {
  const session = createContactSession(generateSecretKey(), 'regtest')
  const peer = { address: address(), key: session.pubkey }
  const contact = { address: peer.address, requestKey: peer.key, name: 'Pat', sendCount: 0, lastSentAt: 0 }
  return { session, peer, contact }
}

function payment() {
  vi.stubGlobal('navigator', { locks: { request: async (_: string, fn: () => void) => fn() } })
  const sender = person()
  const { session, peer } = person()
  saveContact(sender.peer.address, 'Alex', undefined, sender.peer.key)
  const event = sender.session.encode(sender.peer.address, peer, 600, 'Coffee')
  const request = session.decode(event, peer.address, readContacts())!
  const wallet = {
    getAddress: vi.fn().mockResolvedValue(peer.address),
    getSpendableVtxos: vi.fn().mockResolvedValue([{ value: 1000 }]),
    send: vi.fn().mockResolvedValue('txid'),
  }
  const pay = () => payRequest(request, session, wallet, 333)
  return { request, wallet, session, pay }
}

afterEach(() => {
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
  it('retains the request key on rename but drops it on address change', () => {
    const { peer } = person()
    expect(saveContact(peer.address, 'Pat', undefined, peer.key)).toBe(true)
    expect(saveContact(peer.address, 'Sam')).toBe(true)
    expect(readContacts()[0]).toMatchObject({ name: 'Sam', requestKey: peer.key })
    expect(saveContact(peer.address, 'Alex', peer.address)).toBe(true)
    expect(readContacts()[0].requestKey).toBe(peer.key)
    expect(saveContact(address(), 'Sam', undefined, peer.key)).toBe(false)
    expect(saveContact(peer.address, 'Alex', peer.address, null)).toBe(true)
    expect(readContacts()[0]).toMatchObject({ name: 'Alex', address: peer.address })
    expect(readContacts()[0].requestKey).toBeUndefined()
    expect(saveContact(peer.address, 'Alex', peer.address, peer.key)).toBe(true)
    expect(saveContact(address(), 'Alex', peer.address)).toBe(true)
    expect(readContacts()[0].requestKey).toBeUndefined()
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
    const { request, session, wallet, pay } = payment()
    await expect(payRequest(request, person().session, wallet, 333)).rejects.toThrow()
    await declineRequest(request, session)
    await expect(pay()).rejects.toThrow()
    expect(decision(request)).toBe('declined')
    expect(JSON.stringify(localStorage)).not.toContain('Coffee')
    const next = payment()
    forgetContact(next.request.from.address)
    await expect(next.pay()).rejects.toThrow()
    expect(next.wallet.send).not.toHaveBeenCalled()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('leaves a request reviewable if another tab spent the funds before signing', async () => {
    const { request, wallet, pay } = payment()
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

  it('rechecks the session and address after asynchronous checks, before reserving', async () => {
    const { request, wallet, session, pay } = payment()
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
    const { request, wallet, pay } = payment()
    wallet.send.mockImplementationOnce(async () => {
      expect(decision(request)).toBe('submitted')
      saveContact(request.from.address, 'Alex', request.from.address, null)
      return 'paid-tx'
    })
    await expect(pay()).resolves.toBe('paid-tx')
    expect(decision(request)).toBe('paid')
    saveContact(request.from.address, 'Alex', request.from.address, request.from.key)
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).toHaveBeenCalledExactlyOnceWith({
      recipients: [{ address: request.from.address, amount: 600 }],
      validUntil: request.created + 7 * 86400,
    })
  })

  it('releases only definite SDK refusals before submission', async () => {
    const { request, wallet, pay } = payment()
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

  it('does not recreate a cleared journal on a late success after reset', async () => {
    const { request, wallet, session, pay } = payment()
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
    const { request, wallet, pay } = payment()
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
    const { request, wallet, pay } = payment()
    wallet.getAddress.mockImplementationOnce(async () => {
      saveContact(request.from.address, 'Alex', request.from.address, null)
      return request.to.address
    })
    await expect(pay()).rejects.toThrow()
    expect(decision(request)).toBeUndefined()
    expect(wallet.send).not.toHaveBeenCalled()
  })

  it('does not release an attempt without a transaction ID', async () => {
    const { request, wallet, pay } = payment()
    wallet.send.mockResolvedValueOnce('')
    await expect(pay()).resolves.toBe('')
    expect(decision(request)).toBe('submitted')
    await expect(pay()).rejects.toThrow()
    expect(wallet.send).toHaveBeenCalledOnce()
  })

  it.each(['Insufficient funds', 'Timed out'])(
    'keeps an ambiguous failure blocked even if the message is "%s"',
    async (message) => {
      const { request, wallet, pay } = payment()
      wallet.send.mockRejectedValueOnce(new Error(message))
      await expect(pay()).rejects.toThrow(message)
      expect(decision(request)).toBe('submitted')
      await expect(pay()).rejects.toThrow()
      expect(wallet.send).toHaveBeenCalledOnce()
    },
  )
})
