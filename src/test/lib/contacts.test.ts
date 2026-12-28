import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTACTS_KEY,
  REQUEST_KEY_PREFIX,
  contactDisplayName,
  forgetContact,
  readContacts,
  readRecents,
  recordSentRecent,
  rememberSentDestination,
  saveContact,
  saveRecentAsContact,
  savableActivityAddress,
  sendDestination,
} from '../../lib/contacts'

const alice = 'alice@pay.example'
const bitcoin = 'bcrt1pj7fdvrpdsn0cl6722tmcvwcw4yqpe46020g43nhgzl90qq4aqjrs33du9f'
const ark =
  'tark1qplnj2gett9j483fchy6chaxn4y52c4g7n5djh9xua3ywdxw0ldatc3e9xcj9xpx0r5tmr0dgvu2f4s352muklg0tcxx0scnnkraajy9jgz4xl'
const invoice =
  'lnbcrt21u1p5tqtaypp56yzglgfgwsm5pd49996jqvtmpf8fqdk7cq2znnjw5c2j5t8ua38qdql2djkuepqw3hjqs2jfvsxzerywfjhxuccqz95xqztfsp586s5vpsdxt05rm7hr6ycwq5ffmnx2gngv820seugky6j6z2wxqwq9qxpqysgqepuxr82pvlp8lgj7nqu8yp2f5q32323jxddx9qgtjhfhsyzvftgkwx8qv4772fzz46pwyw5ex3u7lf7na8a8403ur3gyeu22gv29rpspefzz2y'
const baseTx = {
  amount: 1,
  boardingTxid: '',
  createdAt: 1,
  explorable: undefined,
  preconfirmed: false,
  redeemTxid: '',
  roundTxid: '',
  settled: true,
  type: 'sent' as const,
}

function beforePermissionWrite(run: () => void) {
  const setItem = Storage.prototype.setItem
  const hook = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
    if (name.startsWith(REQUEST_KEY_PREFIX)) {
      hook.mockRestore()
      run()
    }
    setItem.call(this, name, value)
  })
  return hook
}

describe('contacts', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('records sends as recents, never straight into contacts', () => {
    recordSentRecent(bitcoin, 1000)
    recordSentRecent(alice)
    recordSentRecent(alice, 2000)

    expect(readRecents()).toMatchObject([
      { address: alice, sendCount: 2, lastSentAt: 2000 },
      { address: bitcoin, sendCount: 1, lastSentAt: 1000 },
    ])
    expect(readContacts()).toEqual([])
  })

  it('does not turn one-time payment instructions into recents', () => {
    recordSentRecent(invoice, 1000)
    recordSentRecent(`bitcoin:${bitcoin}?lightning=${invoice}`, 1000)
    expect(readRecents()).toEqual([])
  })

  it('promotes a recent to a contact, keeping its history, and deletes it', () => {
    recordSentRecent(bitcoin, 1000)
    saveRecentAsContact(bitcoin, 'Coffee')
    expect(readContacts()).toMatchObject([{ address: bitcoin, name: 'Coffee', sendCount: 1, lastSentAt: 1000 }])
    // the recent row stays: it is history, not a staging copy
    expect(readRecents()).toHaveLength(1)
    expect(forgetContact(bitcoin)).toBe(true)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toHaveLength(1)
  })

  it('saves a reusable destination without a name', () => {
    saveContact(alice, 'Coffee shop')
    expect(readContacts()).toContainEqual({ address: alice, name: 'Coffee shop', sendCount: 0, lastSentAt: 0 })
    saveContact(alice, '')
    expect(readContacts()).toContainEqual({ address: alice, name: undefined, sendCount: 0, lastSentAt: 0 })
  })

  it.each(['during', 'after'])('does not grant requests to a plain contact re-added %s a delayed code save', (when) => {
    const key = 'aa'.repeat(32)
    expect(saveContact(ark, 'Old')).toBe(true)
    beforePermissionWrite(() => {
      forgetContact(ark)
      if (when === 'during') saveRecentAsContact(ark, 'New')
    })
    const saved = saveContact(ark, 'Old', ark, key)
    if (when === 'after') expect(saveRecentAsContact(ark, 'New')).toBe(true)
    expect(readContacts()).toMatchObject([{ name: 'New', address: ark }])
    expect(readContacts()[0].requestKey).toBeUndefined()
    expect(saved).toBe(false)
    expect(saveContact(ark, 'New', ark, key)).toBe(true)
    recordSentRecent(ark)
    expect(readContacts()[0].requestKey).toBe(key)
  })

  it('keeps a pending verification through an unrelated contact edit', () => {
    const key = 'aa'.repeat(32)
    saveContact(alice, 'Alice')
    beforePermissionWrite(() => {
      saveContact(alice, 'Alicia')
      recordSentRecent(alice)
    })
    expect(saveContact(ark, 'Alex', undefined, key)).toBe(true)
    expect(readContacts()).toMatchObject([
      { name: 'Alicia', sendCount: 1 },
      { name: 'Alex', requestKey: key },
    ])
  })

  it('cannot reactivate a forgotten grant when a third tab restores the pending row', () => {
    let stale = ''
    beforePermissionWrite(() => {
      saveContact(alice, 'Alice')
      stale = localStorage.getItem(CONTACTS_KEY)!
      forgetContact(ark)
      saveRecentAsContact(ark, 'New')
      localStorage.setItem(CONTACTS_KEY, stale)
    })
    const saved = saveContact(ark, 'Old', undefined, 'aa'.repeat(32))
    expect(stale).toBeTruthy()
    expect(readContacts().find((c) => c.address === ark)?.requestKey).toBeUndefined()
    expect(saved).toBe(false)
  })

  it('keeps the existing permission when verifying the same code under a storage quota', () => {
    const key = 'aa'.repeat(32)
    expect(saveContact(ark, 'Alex', undefined, key)).toBe(true)
    const fail = vi.fn(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    const hook = beforePermissionWrite(fail)
    const saved = saveContact(ark, 'Alexandra', ark, key)
    hook.mockRestore()
    expect(readContacts()).toMatchObject([{ name: 'Alexandra', requestKey: key }])
    expect(saved).toBe(true)
    expect(fail).not.toHaveBeenCalled()
  })

  it.each([false, true])('a late save cannot revoke a successful verification, reconnected = %s', (reconnect) => {
    const key = 'aa'.repeat(32)
    const newerKey = reconnect ? 'bb'.repeat(32) : key
    let newerSaved = false
    beforePermissionWrite(() => {
      if (reconnect) forgetContact(ark)
      newerSaved = saveContact(ark, 'New', undefined, newerKey)
    })
    const olderSaved = saveContact(ark, 'Old', undefined, key)
    expect(newerSaved).toBe(true)
    expect(olderSaved).toBe(false)
    expect(readContacts()).toMatchObject([{ name: 'New', requestKey: newerKey }])
  })

  it('ignores a permission from an older preview with no matching contact binding', () => {
    localStorage.setItem(REQUEST_KEY_PREFIX + ark, 'aa'.repeat(32))
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([{ address: ark, name: 'Alex', sendCount: 0, lastSentAt: 0 }]))
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('keeps the saved contact but rejects a malformed key even when its grant ID matches', () => {
    expect(saveContact(ark, 'Alex', undefined, 'aa'.repeat(32))).toBe(true)
    const grant = Object.keys(localStorage).find((key) => key.startsWith(REQUEST_KEY_PREFIX))!
    localStorage.setItem(grant, 'invalid')
    expect(readContacts()).toMatchObject([{ address: ark, name: 'Alex', requestKey: undefined }])
  })

  it('can use and revoke a matching permission from the previous preview', () => {
    const key = 'aa'.repeat(32)
    const contact = { address: ark, name: 'Alex', lastSentAt: 0, sendCount: 0, requestGrant: 'previous' }
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([contact]))
    localStorage.setItem(REQUEST_KEY_PREFIX + ark, JSON.stringify({ id: contact.requestGrant, key }))
    expect(readContacts()[0].requestKey).toBe(key)
    expect(saveContact(ark, 'Alex', ark, null)).toBe(true)
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([contact]))
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('refuses to save a destination that cannot be reused', () => {
    expect(saveContact(invoice, 'One-time')).toBe(false)
    expect(readContacts()).toEqual([])
  })

  it('keeps a saved contact stats in step with later sends', () => {
    recordSentRecent(bitcoin, 1000)
    saveRecentAsContact(bitcoin, 'Coffee')
    recordSentRecent(bitcoin, 2000)
    expect(readContacts()).toMatchObject([{ address: bitcoin, sendCount: 2, lastSentAt: 2000 }])
  })

  it('a stale save tick never overwrites the name of a saved contact', () => {
    saveContact(alice, 'Alice')
    expect(rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: 'Bob' } }, 5000)).toBe(false)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1 }])
  })

  it('the save tick adds an unnamed contact only when none exists', () => {
    rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: '' } }, 5000)
    expect(readContacts()).toMatchObject([{ address: alice, sendCount: 1, lastSentAt: 5000 }])
    expect(readContacts()[0].name).toBeUndefined()
  })

  it('saves the tick name only for the payee it was ticked for', () => {
    const tick = { address: alice, name: 'Alice' }
    expect(rememberSentDestination({ arkAddress: ark, saveAsContact: tick }, 5000)).toBe(false)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toMatchObject([{ address: ark }])

    expect(rememberSentDestination({ lnUrl: alice, saveAsContact: tick }, 6000)).toBe(true)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1, lastSentAt: 6000 }])
  })

  it('keeps the contact key and history when its destination is edited', () => {
    recordSentRecent(bitcoin, 1000)
    saveContact(bitcoin, 'Coffee')
    saveContact(alice, 'Coffee', bitcoin)
    expect(readContacts()).toMatchObject([{ address: alice, sendCount: 1, lastSentAt: 1000, name: 'Coffee' }])
    expect(readContacts()).toHaveLength(1)
  })

  it('uses the entered reusable destination, not an invoice on the payment URI', () => {
    const raw = `bitcoin:${bitcoin}?ark=${ark}&lightning=${invoice}`
    const send = { recipient: raw, address: bitcoin, arkAddress: ark, invoice }
    expect(sendDestination(send)).toBe(ark)
    expect(sendDestination({ ...send, recipient: undefined })).toBe(ark)
    expect(sendDestination({ recipient: undefined, address: bitcoin, invoice })).toBe(bitcoin)
  })

  it('ignores malformed stored records and storage failures', () => {
    localStorage.setItem('contacts', '{bad json')
    expect(readContacts()).toEqual([])
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage full')
    })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })
    expect(() => recordSentRecent(alice, 0)).not.toThrow()
  })

  it('migrates pre-split unnamed contacts into recents', () => {
    localStorage.setItem('contacts', JSON.stringify([{ address: alice, sendCount: 3, lastSentAt: 50 }]))
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([{ address: alice, sendCount: 3, lastSentAt: 50 }])
    expect(JSON.parse(localStorage.getItem('contacts')!)).toEqual([])
  })

  it('shows the full address for an unnamed contact', () => {
    expect(contactDisplayName({ address: 'user@pay.example.com', sendCount: 0, lastSentAt: 0 })).toBe(
      'user@pay.example.com',
    )
  })

  it('drops stored records whose name is not text', () => {
    localStorage.setItem('contacts', JSON.stringify([{ address: alice, name: 42, sendCount: 1, lastSentAt: 1 }]))
    expect(readContacts()).toEqual([])
  })

  it('offers a save action only for a reusable sent destination', () => {
    expect(savableActivityAddress({ ...baseTx, destination: bitcoin })).toBe(bitcoin)
    expect(savableActivityAddress({ ...baseTx, destination: invoice })).toBeUndefined()
    expect(savableActivityAddress({ ...baseTx, type: 'received' as const })).toBeUndefined()
  })
})
