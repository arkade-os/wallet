import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress, networks } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { forgetContact, readContacts, saveContact } from '../../lib/contacts'
import {
  createContactSession,
  decideRequest,
  decision,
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
  it('reserves an intent once, persists decline and rechecks contact membership and session at signing', async () => {
    vi.stubGlobal('navigator', { locks: { request: async (_: string, fn: () => void) => fn() } })
    const a = person(),
      b = person()
    saveContact(a.peer.address, 'Alex', undefined, a.peer.key)
    const receive = () =>
      b.session.decode(a.session.encode(a.peer.address, b.peer, 150, 'Coffee'), b.peer.address, readContacts())!
    const first = receive(),
      second = receive(),
      third = receive()
    await decideRequest(first, 'declined', b.session)
    await expect(decideRequest(first, 'submitted', b.session)).rejects.toThrow()
    expect(decision(first)).toBe('declined')
    await expect(decideRequest(second, 'submitted', a.session)).rejects.toThrow()
    await decideRequest(second, 'submitted', b.session)
    await expect(decideRequest(second, 'submitted', b.session)).rejects.toThrow()
    await decideRequest(second, 'paid', b.session)
    expect(decision(second)).toBe('paid')
    expect(JSON.stringify(localStorage)).not.toContain('Coffee')
    forgetContact(a.peer.address)
    await expect(decideRequest(third, 'submitted', b.session)).rejects.toThrow()
  })
})
