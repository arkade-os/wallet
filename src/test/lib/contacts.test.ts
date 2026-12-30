import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { waitForContactRevision } from '../../lib/contactLock'
import {
  CONTACTS_KEY,
  GRANT_PREFIX,
  REQUEST_KEY_PREFIX,
  contactDisplayName,
  forgetContact,
  readContacts,
  readRecents,
  recordSentRecent,
  rememberSentDestination,
  saveContact,
  saveNewContact,
  saveRecentAsContact,
  savableActivityAddress,
  sendDestination,
  startInboxLink,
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
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('records sends as recents, never straight into contacts', async () => {
    await recordSentRecent(bitcoin, 1000)
    await recordSentRecent(alice)
    await recordSentRecent(alice, 2000)

    expect(readRecents()).toMatchObject([
      { address: alice, sendCount: 2, lastSentAt: 2000 },
      { address: bitcoin, sendCount: 1, lastSentAt: 1000 },
    ])
    expect(readContacts()).toEqual([])
  })

  it('does not turn one-time payment instructions into recents', async () => {
    await recordSentRecent(invoice, 1000)
    await recordSentRecent(`bitcoin:${bitcoin}?lightning=${invoice}`, 1000)
    expect(readRecents()).toEqual([])
  })

  it('promotes a recent to a contact, keeping its history, and deletes it', async () => {
    await recordSentRecent(bitcoin, 1000)
    await saveRecentAsContact(bitcoin, 'Coffee')
    expect(readContacts()).toMatchObject([{ address: bitcoin, name: 'Coffee', sendCount: 1, lastSentAt: 1000 }])
    // the recent row stays: it is history, not a staging copy
    expect(readRecents()).toHaveLength(1)
    expect(await forgetContact(bitcoin)).toBe(true)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toHaveLength(1)
  })

  it('saves a reusable destination without a name', async () => {
    await saveContact(alice, 'Coffee shop')
    expect(readContacts()).toContainEqual({ address: alice, name: 'Coffee shop', sendCount: 0, lastSentAt: 0 })
    await saveContact(alice, '')
    expect(readContacts()).toContainEqual({ address: alice, name: undefined, sendCount: 0, lastSentAt: 0 })
  })

  it.each(['during', 'after'])(
    'does not grant requests to a plain contact re-added %s a delayed code save',
    async (when) => {
      const key = 'aa'.repeat(32)
      expect(await saveContact(ark, 'Old')).toBe(true)
      beforePermissionWrite(() => {
        forgetContact(ark)
        if (when === 'during') saveRecentAsContact(ark, 'New')
      })
      const saved = await saveContact(ark, 'Old', ark, key)
      if (when === 'after') expect(await saveRecentAsContact(ark, 'New')).toBe(true)
      expect(readContacts()).toMatchObject([{ name: 'New', address: ark }])
      expect(readContacts()[0].requestKey).toBeUndefined()
      expect(saved).toBe(false)
      expect(await saveContact(ark, 'New', ark, key)).toBe(true)
      await recordSentRecent(ark)
      expect(readContacts()[0].requestKey).toBe(key)
    },
  )

  it('keeps a pending verification through an unrelated contact edit', async () => {
    const key = 'aa'.repeat(32)
    await saveContact(alice, 'Alice')
    beforePermissionWrite(() => {
      saveContact(alice, 'Alicia')
      recordSentRecent(alice)
    })
    expect(await saveContact(ark, 'Alex', undefined, key)).toBe(true)
    expect(readContacts()).toMatchObject([
      { name: 'Alicia', sendCount: 1 },
      { name: 'Alex', requestKey: key },
    ])
  })

  it('lets only one of two overlapping verifications use the same request key', async () => {
    const key = 'aa'.repeat(32)
    let second: Promise<boolean> | undefined
    beforePermissionWrite(() => {
      second = saveContact(bitcoin, 'Other', undefined, key)
    })
    const first = await saveContact(ark, 'Alex', undefined, key)
    expect(await second).toBe(true)
    expect(first).toBe(false)
    expect(readContacts().filter((c) => c.requestKey === key)).toMatchObject([{ address: bitcoin }])
  })

  it('revokes an absent contact even if another tab later writes its old row', async () => {
    await saveContact(ark, 'Alex', undefined, 'aa'.repeat(32))
    const stale = localStorage.getItem(CONTACTS_KEY)!
    localStorage.setItem(CONTACTS_KEY, '[]')
    expect(await forgetContact(ark)).toBe(true)
    expect(Object.keys(localStorage).some((k) => k.startsWith(REQUEST_KEY_PREFIX))).toBe(false)
    await saveRecentAsContact(ark, 'New')
    localStorage.setItem(CONTACTS_KEY, stale)
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('still removes request keys if a grant cannot be deleted', async () => {
    await saveContact(ark, 'Alex', undefined, 'aa'.repeat(32))
    const grant = Object.keys(localStorage).find((key) => key.startsWith(GRANT_PREFIX))!
    localStorage.setItem(REQUEST_KEY_PREFIX + ark, 'old')
    const remove = Storage.prototype.removeItem
    const hook = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (key === grant) throw new DOMException(ark, 'SecurityError')
      remove.call(this, key)
    })
    expect(await forgetContact(ark)).toBe(false)
    expect(Object.keys(localStorage).some((key) => key.startsWith(REQUEST_KEY_PREFIX))).toBe(false)
    expect(readContacts()).toMatchObject([{ address: ark, requestKey: undefined }])
    hook.mockRestore()
    expect(await forgetContact(ark)).toBe(true)
    expect(localStorage.getItem(grant)).toBeNull()
  })

  it('reads the latest verified list inside the same lock for edits and sent history', async () => {
    await saveContact(alice, 'Alice')
    await saveContact(ark, 'Alex')
    const jobs: (() => void)[] = []
    const request = vi.fn(
      (_name: string, run: () => boolean) => new Promise<boolean>((resolve) => jobs.push(() => resolve(run()))),
    )
    vi.stubGlobal('navigator', { locks: { request } })
    const key = 'aa'.repeat(32)
    const verified = saveContact(ark, 'Alex', ark, key)
    const renamed = saveContact(alice, 'Alicia')
    const sent = rememberSentDestination({ lnUrl: alice }, 2000)
    expect(request.mock.calls.map(([name]) => name)).toEqual(Array(3).fill('wallet.contacts'))
    expect(readContacts().some((c) => c.requestKey)).toBe(false)
    for (const run of jobs) run()
    expect(await Promise.all([verified, renamed, sent])).toEqual([true, true, false])
    expect(readContacts()).toMatchObject([
      { name: 'Alicia', sendCount: 1 },
      { name: 'Alex', requestKey: key },
    ])
  })

  it('does not apply a queued verification after another tab resets the wallet', async () => {
    localStorage.setItem('wallet', JSON.stringify({ pubkey: 'original' }))
    const request = async (_name: string, run: () => boolean) => {
      localStorage.clear()
      return run()
    }
    vi.stubGlobal('navigator', { locks: { request } })
    expect(await saveContact(ark, 'Alex', undefined, 'aa'.repeat(32))).toBe(false)
    expect(localStorage.length).toBe(0)
  })

  it.each(['unlink', 'move'])('checks the reviewed grant inside the lock before a pending %s', async (action) => {
    const key = 'aa'.repeat(32)
    await saveContact(ark, 'Alex', undefined, key)
    const reviewed = readContacts()[0].requestGrant
    const request = async (_: string, run: () => boolean) => {
      vi.unstubAllGlobals()
      await saveContact(ark, 'Alex', ark, null)
      await saveContact(ark, 'New', ark, key)
      return run()
    }
    vi.stubGlobal('navigator', { locks: { request } })
    const saved = await (action === 'unlink'
      ? saveContact(ark, 'Old', ark, null, reviewed)
      : saveContact(bitcoin, 'Old', ark, undefined, reviewed))
    expect(saved).toBe(false)
    expect(readContacts()).toMatchObject([{ address: ark, name: 'New', requestKey: key }])
    expect(readContacts()[0].requestGrant).not.toBe(reviewed)
    expect(await saveContact(ark, 'Rename', ark, undefined, reviewed)).toBe(true)
    expect(readContacts()[0].requestKey).toBe(key)
    expect(await forgetContact(ark)).toBe(true)
    expect(readContacts()).toEqual([])
  })

  it('refuses to move a newly linked contact or reinstall a revoked permission from a stale edit', async () => {
    const key = 'aa'.repeat(32)
    await saveContact(ark, 'Alex')
    await saveContact(ark, 'Alex', ark, key, null)
    expect(await saveContact(alice, 'Alex', ark, undefined, null)).toBe(false)
    const reviewed = readContacts()[0].requestGrant
    expect(await saveContact(ark, 'Alex', ark, null, reviewed)).toBe(true)
    expect(await saveContact(ark, 'Alex', ark, key, reviewed)).toBe(false)
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('retries saving only a missing contact without changing history or a concurrent verification', async () => {
    await recordSentRecent(ark, 1000)
    const key = 'aa'.repeat(32)
    const request = async (_: string, run: () => boolean) => {
      vi.unstubAllGlobals()
      await saveContact(ark, 'Verified', undefined, key)
      return run()
    }
    vi.stubGlobal('navigator', { locks: { request } })
    expect(await saveNewContact(ark, 'Retry')).toBe(false)
    expect(readContacts()).toMatchObject([{ name: 'Verified', requestKey: key }])
    await forgetContact(ark)
    expect(await saveNewContact(ark, 'Retry')).toBe(true)
    expect(readContacts()).toMatchObject([{ name: 'Retry', sendCount: 1, lastSentAt: 1000 }])
    expect(readRecents()).toMatchObject([{ address: ark, sendCount: 1, lastSentAt: 1000 }])
  })

  it('waits for all changes from the previous writer before reading even after the lock is granted', async () => {
    const read = vi.fn()
    const waiting = waitForContactRevision(2).then(read)
    const advance = (n: number) => {
      localStorage.setItem('contacts.revision', String(n))
      window.dispatchEvent(new StorageEvent('storage', { key: 'contacts.revision' }))
    }
    advance(1)
    await Promise.resolve()
    expect(read).not.toHaveBeenCalled()
    advance(2)
    await waiting
    expect(read).toHaveBeenCalledOnce()
  })

  it.each([undefined, 1])('refuses stale data without a matching reset (last reset %s)', async (cleared) => {
    vi.useFakeTimers()
    const write = vi.fn()
    const waiting = expect(waitForContactRevision(2, cleared).then(write)).rejects.toThrow('out of sync')
    await vi.runAllTimersAsync()
    await waiting
    expect(write).not.toHaveBeenCalled()
  })

  it('accepts a reset without a marker only after the cleared address book reaches this tab', async () => {
    vi.useFakeTimers()
    localStorage.setItem('contacts.revision', '1')
    await saveContact(alice, 'Alice')
    const ready = vi.fn()
    const pending = waitForContactRevision(2, 2).then(ready)
    localStorage.removeItem('contacts.revision')
    window.dispatchEvent(new StorageEvent('storage'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).not.toHaveBeenCalled()
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage'))
    await pending
    expect(ready).toHaveBeenCalledOnce()
    expect(localStorage.getItem('contacts.revision')).toBe('2')
  })

  it('refuses the first edit after reset until it can restore the revision', async () => {
    const write = vi.fn()
    const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    await expect(waitForContactRevision(2, 2).then(write)).rejects.toThrow('Storage full')
    expect(write).not.toHaveBeenCalled()
    fail.mockRestore()
    await waitForContactRevision(2, 2).then(write)
    expect(write).toHaveBeenCalledOnce()
    expect(localStorage.getItem('contacts.revision')).toBe('2')
  })

  it.each(['local', 'database'])('does not save an edit when the %s revision cannot be reserved', async (failure) => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => void) => run() } })
    expect(await saveContact(alice, 'Alice')).toBe(true)
    const fail = () => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    }
    const set = Storage.prototype.setItem
    const blocked =
      failure === 'local'
        ? vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (key === 'contacts.revision') fail()
            set.call(this, key, value)
          })
        : vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(fail)
    expect(await saveContact(alice, 'Changed')).toBe(false)
    expect(readContacts()[0].name).toBe('Alice')
    blocked.mockRestore()
    expect(await saveContact(alice, 'Changed')).toBe(true)
  })

  it('recovers an older wallet reset only after reloading the same tab with empty contact storage', async () => {
    vi.useFakeTimers()
    const stale = expect(waitForContactRevision(3)).rejects.toThrow('out of sync')
    await vi.runAllTimersAsync()
    await stale
    const repeated = expect(waitForContactRevision(3)).rejects.toThrow('out of sync')
    await vi.runAllTimersAsync()
    await repeated
    sessionStorage.setItem('contacts.retryRevision', '3:1')
    await waitForContactRevision(3)
    expect(localStorage.getItem('contacts.revision')).toBe('3')
  })

  it('keeps plain contacts created by a previous wallet after reset', async () => {
    vi.useFakeTimers()
    sessionStorage.setItem('contacts.retryRevision', '3:1')
    localStorage.setItem('contacts.split.v1', '1')
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([{ address: alice, name: 'Alice', sendCount: 0, lastSentAt: 0 }]))
    const pending = waitForContactRevision(3)
    await vi.runAllTimersAsync()
    await pending
    expect(readContacts()[0].name).toBe('Alice')
    expect(localStorage.getItem('contacts.revision')).toBe('3')
  })

  it('never treats a remaining decision journal as an older wallet reset', async () => {
    vi.useFakeTimers()
    sessionStorage.setItem('contacts.retryRevision', '3:1')
    localStorage.setItem('contacts.requests.v1.inbox', '{}')
    const pending = expect(waitForContactRevision(3)).rejects.toThrow('out of sync')
    await vi.runAllTimersAsync()
    await pending
    expect(localStorage.getItem('contacts.revision')).toBeNull()
  })

  it('reports the stored edit if the marker becomes unavailable only after the list write', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => void) => run() } })
    const set = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'contacts.revision' && this.getItem(CONTACTS_KEY)) throw new Error('storage unavailable')
      set.call(this, key, value)
    })
    expect(await saveContact(alice, 'Alice')).toBe(true)
    expect(readContacts()[0].name).toBe('Alice')
    expect(console.error).toHaveBeenCalled()
  })

  it('withholds both permissions when an older version saved a duplicate key', async () => {
    const key = 'aa'.repeat(32)
    await saveContact(ark, 'Alex', undefined, key)
    await saveContact(bitcoin, 'Other', undefined, 'bb'.repeat(32))
    for (const slot of Object.keys(localStorage)) {
      if (slot.startsWith(REQUEST_KEY_PREFIX)) localStorage.setItem(slot, key)
    }
    expect(readContacts()).toHaveLength(2)
    expect(readContacts().every((contact) => !contact.requestKey)).toBe(true)
    expect(await forgetContact(bitcoin)).toBe(true)
    expect(readContacts()).toMatchObject([{ address: ark, requestKey: key }])
  })

  it('cannot reactivate a forgotten grant when a third tab restores the pending row', async () => {
    let stale = ''
    beforePermissionWrite(() => {
      saveContact(alice, 'Alice')
      stale = localStorage.getItem(CONTACTS_KEY)!
      forgetContact(ark)
      saveRecentAsContact(ark, 'New')
      localStorage.setItem(CONTACTS_KEY, stale)
    })
    const saved = await saveContact(ark, 'Old', undefined, 'aa'.repeat(32))
    expect(stale).toBeTruthy()
    expect(readContacts().find((c) => c.address === ark)?.requestKey).toBeUndefined()
    expect(saved).toBe(false)
  })

  it('retries an invitation after a failed key write without disturbing a different contact', async () => {
    const key = 'aa'.repeat(32)
    expect(await saveContact(ark, 'Alex', undefined, 'bb'.repeat(32))).toBe(true)
    const before = readContacts()
    const link = () => startInboxLink(() => true)!(alice, key)
    beforePermissionWrite(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    expect(await link()).toBe(false)
    expect(readContacts()).toEqual(before)
    expect(await link()).toBe(true)
    expect(readContacts()).toContainEqual(before[0])
    expect(readContacts()).toContainEqual(expect.objectContaining({ address: alice, requestKey: key }))
  })

  it('keeps a concurrent contact and its permission when an invitation fails', async () => {
    const newerKey = 'bb'.repeat(32)
    const link = () => startInboxLink(() => true)!(alice, 'aa'.repeat(32))
    let replaced: Promise<boolean> | undefined
    beforePermissionWrite(() => {
      forgetContact(alice)
      replaced = saveContact(alice, 'Other', undefined, newerKey)
    })
    expect(await link()).toBe(false)
    expect(await replaced).toBe(true)
    expect(await link()).toBe(false)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Other', requestKey: newerKey }])
  })

  it('keeps the existing permission when verifying the same code under a storage quota', async () => {
    const key = 'aa'.repeat(32)
    expect(await saveContact(ark, 'Alex', undefined, key)).toBe(true)
    const fail = vi.fn(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    const hook = beforePermissionWrite(fail)
    const saved = await saveContact(ark, 'Alexandra', ark, key)
    hook.mockRestore()
    expect(readContacts()).toMatchObject([{ name: 'Alexandra', requestKey: key }])
    expect(saved).toBe(true)
    expect(fail).not.toHaveBeenCalled()
  })

  it.each([false, true])('a late save cannot revoke a successful verification, reconnected = %s', async (reconnect) => {
    const key = 'aa'.repeat(32)
    const newerKey = reconnect ? 'bb'.repeat(32) : key
    let newerSaved: Promise<boolean> | undefined
    beforePermissionWrite(() => {
      if (reconnect) forgetContact(ark)
      newerSaved = saveContact(ark, 'New', undefined, newerKey)
    })
    const olderSaved = await saveContact(ark, 'Old', undefined, key)
    expect(await newerSaved).toBe(true)
    expect(olderSaved).toBe(false)
    expect(readContacts()).toMatchObject([{ name: 'New', requestKey: newerKey }])
  })

  it('ignores a permission from an older preview with no matching contact binding', () => {
    localStorage.setItem(REQUEST_KEY_PREFIX + ark, 'aa'.repeat(32))
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([{ address: ark, name: 'Alex', sendCount: 0, lastSentAt: 0 }]))
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('keeps the saved contact but rejects a malformed key even when its grant ID matches', async () => {
    expect(await saveContact(ark, 'Alex', undefined, 'aa'.repeat(32))).toBe(true)
    const [stored] = JSON.parse(localStorage.getItem(CONTACTS_KEY)!)
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([{ ...stored, requestKey: 'bb'.repeat(32) }]))
    expect(readContacts()[0].requestKey).toBe('aa'.repeat(32))
    const grant = Object.keys(localStorage).find((key) => key.startsWith(REQUEST_KEY_PREFIX))!
    localStorage.setItem(grant, 'invalid')
    expect(readContacts()).toMatchObject([{ address: ark, name: 'Alex', requestKey: undefined }])
  })

  it('can use and revoke a matching permission from the previous preview', async () => {
    const key = 'aa'.repeat(32)
    const contact = { address: ark, name: 'Alex', lastSentAt: 0, sendCount: 0, requestGrant: 'previous' }
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([contact]))
    localStorage.setItem(REQUEST_KEY_PREFIX + ark, JSON.stringify({ id: contact.requestGrant, key }))
    expect(readContacts()[0].requestKey).toBe(key)
    expect(await saveContact(ark, 'Alex', ark, null)).toBe(true)
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([contact]))
    expect(readContacts()[0].requestKey).toBeUndefined()
  })

  it('refuses to save a destination that cannot be reused', async () => {
    expect(await saveContact(invoice, 'One-time')).toBe(false)
    expect(readContacts()).toEqual([])
  })

  it('keeps a saved contact stats in step with later sends', async () => {
    await recordSentRecent(bitcoin, 1000)
    await saveRecentAsContact(bitcoin, 'Coffee')
    await recordSentRecent(bitcoin, 2000)
    expect(readContacts()).toMatchObject([{ address: bitcoin, sendCount: 2, lastSentAt: 2000 }])
  })

  it('a stale save tick never overwrites the name of a saved contact', async () => {
    await saveContact(alice, 'Alice')
    expect(await rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: 'Bob' } }, 5000)).toBe(
      false,
    )
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1 }])
  })

  it('the save tick adds an unnamed contact only when none exists', async () => {
    await rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: '' } }, 5000)
    expect(readContacts()).toMatchObject([{ address: alice, sendCount: 1, lastSentAt: 5000 }])
    expect(readContacts()[0].name).toBeUndefined()
  })

  it('saves the tick name only for the payee it was ticked for', async () => {
    const tick = { address: alice, name: 'Alice' }
    expect(await rememberSentDestination({ arkAddress: ark, saveAsContact: tick }, 5000)).toBe(false)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toMatchObject([{ address: ark }])

    expect(await rememberSentDestination({ lnUrl: alice, saveAsContact: tick }, 6000)).toBe(true)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1, lastSentAt: 6000 }])
  })

  it('keeps the contact key and history when its destination is edited', async () => {
    await recordSentRecent(bitcoin, 1000)
    await saveContact(bitcoin, 'Coffee')
    await saveContact(alice, 'Coffee', bitcoin)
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

  it('reports a quota failure without logging the storage key, contact or browser error', async () => {
    await saveContact(alice, 'Alice')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key) => {
      throw new DOMException(key + alice, 'QuotaExceededError')
    })
    expect(await saveContact(alice, 'New')).toBe(false)
    expect(vi.mocked(console.error).mock.calls).toEqual([['Contact storage quota exceeded']])
    expect(readContacts()[0].name).toBe('Alice')
  })

  it('ignores malformed stored records and storage failures', async () => {
    localStorage.setItem('contacts', '{bad json')
    expect(readContacts()).toEqual([])
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage full')
    })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })
    await expect(recordSentRecent(alice, 0)).resolves.toBe(false)
    expect(vi.mocked(console.error).mock.calls).toEqual([['Failed to update contact storage']])
  })

  it('orders merged recents by latest send then address before migration', () => {
    const older = { address: ark, sendCount: 1, lastSentAt: 100 }
    const duplicate = { address: bitcoin, sendCount: 4, lastSentAt: 50 }
    const newest = { address: alice, sendCount: 2, lastSentAt: 200 }
    localStorage.setItem('recents', JSON.stringify([older, duplicate]))
    localStorage.setItem(CONTACTS_KEY, JSON.stringify([newest, { ...newest, address: bitcoin }]))
    expect(readRecents()).toEqual([newest, { ...duplicate, lastSentAt: 200 }, older])
  })

  it('migrates pre-split unnamed contacts into recents', async () => {
    localStorage.setItem('contacts', JSON.stringify([{ address: alice, sendCount: 3, lastSentAt: 50 }]))
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([{ address: alice, sendCount: 3, lastSentAt: 50 }])
    await recordSentRecent(bitcoin, 1000)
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
