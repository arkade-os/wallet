import { isValidArkAddress } from '@arkade-os/sdk'
import { isValidLnUrl } from '@arkade-os/lnurl-client'
import { isBTCAddress } from './address'
import { decodeBip21 } from './bip21'
import { consoleError } from './logs'
import { newRequestId } from './requestId'
import { getStorageItem, setStorageItemSafely } from './storage'
import type { SendInfo } from '../providers/flow'
import type { Tx } from './types'

export interface Contact {
  address: string
  requestKey?: string
  name?: string
  sendCount: number
  lastSentAt: number
}

/** A payee seen in history, never a contact until the user saves it. */
export type Recent = Omit<Contact, 'name' | 'requestKey'>

export const CONTACTS_KEY = 'contacts'
export const REQUEST_KEY_PREFIX = 'contacts.requestKey.v1.'
const GRANT_PREFIX = 'contacts.requestGrant.v1.'
const RECENTS_KEY = 'recents'
const SPLIT_KEY = 'contacts.split.v1'

export const validRequestKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)

type ContactRecord = Contact & { requestGrant?: string }

// The address binding exists before the list write. Forget can cancel it even while the key write is pending.
function permissionFor({ address, requestGrant }: ContactRecord) {
  if (!requestGrant || typeof requestGrant !== 'string') return
  if (getStorageItem(GRANT_PREFIX + requestGrant, undefined, (value) => value) === address) {
    const key = getStorageItem(REQUEST_KEY_PREFIX + requestGrant, undefined, (value) => value)
    return { requestGrant, requestKey: validRequestKey(key) ? key : undefined }
  }
  // Earlier previews kept the matching ID and key in one per-address slot.
  const grant = getStorageItem<{ id: unknown; key: unknown } | undefined>(
    REQUEST_KEY_PREFIX + address,
    undefined,
    JSON.parse,
  )
  if (grant?.id === requestGrant && validRequestKey(grant.key)) return { requestGrant, requestKey: grant.key }
}

function writePermission(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return localStorage.getItem(key) === value
  } catch {
    return false
  }
}

function removeGrant(id: string) {
  return writePermission(GRANT_PREFIX + id, null) && writePermission(REQUEST_KEY_PREFIX + id, null)
}

function revokeGrant({ address, requestGrant }: ContactRecord) {
  if (requestGrant && !removeGrant(requestGrant)) return false
  return writePermission(REQUEST_KEY_PREFIX + address, null)
}

function clearRequestKeys(): boolean {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(REQUEST_KEY_PREFIX) || key.startsWith(GRANT_PREFIX)) localStorage.removeItem(key)
    }
    return true
  } catch {
    return false
  }
}

const readList = (key: string): ContactRecord[] => {
  const stored = getStorageItem<unknown>(key, [], JSON.parse)
  if (!Array.isArray(stored)) return []
  return stored
    .filter(
      (item) =>
        item &&
        typeof item.address === 'string' &&
        (item.name === undefined || typeof item.name === 'string') &&
        Number.isFinite(item.sendCount) &&
        Number.isFinite(item.lastSentAt),
    )
    .map((item) => {
      const permission = key === CONTACTS_KEY ? permissionFor(item) : undefined
      return { ...item, requestKey: permission?.requestKey, requestGrant: permission?.requestGrant }
    })
    .sort((a, b) => b.lastSentAt - a.lastSentAt || a.address.localeCompare(b.address))
}

const writeList = (key: string, list: ContactRecord[]): boolean => {
  const data = JSON.stringify(list.map((item) => ({ ...item, requestKey: undefined })))
  setStorageItemSafely(key, data, 'Failed to save contact')
  try {
    return localStorage.getItem(key) === data
  } catch {
    return false
  }
}

export function isReusableContact(address: string): boolean {
  try {
    if (address.startsWith('bitcoin:')) {
      const { address: bitcoin, arkAddress, lnUrl, invoice } = decodeBip21(address)
      return Boolean(lnUrl || arkAddress || (bitcoin && !invoice))
    }
    return isValidLnUrl(address.toLowerCase()) || isValidArkAddress(address.toLowerCase()) || isBTCAddress(address)
  } catch {
    return false
  }
}

export function sendDestination(
  send: Pick<SendInfo, 'address' | 'arkAddress' | 'lnUrl' | 'recipient' | 'invoice'>,
): string | undefined {
  const recipient = send.recipient?.trim()
  if (recipient?.startsWith('bitcoin:')) {
    try {
      const { address: reusableAddress } = decodeBip21(recipient)
      const { arkAddress: ark } = decodeBip21(recipient)
      return ark || reusableAddress
    } catch {
      return undefined
    }
  }
  return send.lnUrl || send.arkAddress || send.address
}

export function contactDisplayName(contact: Contact | undefined): string {
  return contact ? contact.name || contact.address : ''
}

function readContactRecords(): ContactRecord[] {
  // Before the split, every automatic send entry was written straight into
  // contacts. Migrate those unnamed entries once; after the marker is set an
  // unnamed contact is something the user chose to save and must stay put.
  const stored = readList(CONTACTS_KEY)
  if (splitMigrated()) return stored
  const unnamed = stored.filter((contact) => !contact.name?.trim())
  if (unnamed.length) migrateUnnamed(unnamed)
  markSplitMigrated()
  return readList(CONTACTS_KEY)
}

export function readContacts(): Contact[] {
  return readContactRecords().map(({ address, name, sendCount, lastSentAt, requestKey }) => ({
    address,
    name,
    sendCount,
    lastSentAt,
    requestKey,
  }))
}

/** Replaces the address book without request permissions. Use saveContact for edits. */
export function saveContacts(contacts: Contact[]): boolean {
  return writeList(CONTACTS_KEY, withoutRequestKeys(contacts))
}

// Backups can outlive a revocation. Only a locally verified code enables requests.
export function withoutRequestKeys(contacts: Contact[]) {
  return contacts.map((contact) => ({ ...contact, requestKey: undefined, requestGrant: undefined }))
}

export function restoreContacts(contacts: Contact[], split: boolean): boolean {
  // Finish migrating local legacy entries before installing a restored snapshot.
  readContacts()
  if (!splitMigrated() || !clearRequestKeys() || !saveContacts(contacts)) return false
  const unnamed = split ? [] : contacts.filter((contact) => !contact.name?.trim())
  return !unnamed.length || migrateUnnamed(unnamed)
}

const splitMigrated = (): boolean => {
  try {
    return localStorage.getItem(SPLIT_KEY) === '1'
  } catch {
    return false
  }
}

const markSplitMigrated = (): void => {
  try {
    localStorage.setItem(SPLIT_KEY, '1')
  } catch (err) {
    consoleError(err, 'Failed to finish contacts migration')
  }
}

const migrateUnnamed = (unnamed: Contact[]): boolean => {
  if (!unnamed.length) return true
  const recents = readRecents()
  const merged = [...recents]
  for (const item of unnamed) {
    const { address, sendCount, lastSentAt } = item
    const known = merged.find((recent) => recent.address === address)
    if (known) {
      known.sendCount = Math.max(known.sendCount, sendCount)
      known.lastSentAt = Math.max(known.lastSentAt, lastSentAt)
    } else {
      merged.push({ address, sendCount, lastSentAt })
    }
  }
  const recentsSaved = writeList(RECENTS_KEY, merged)
  if (!recentsSaved) return false // don't remove from contacts if recents didn't land
  return writeList(
    CONTACTS_KEY,
    readList(CONTACTS_KEY).filter((c) => c.name?.trim()),
  )
}

export function readRecents(): Recent[] {
  return readList(RECENTS_KEY)
}

export function saveContact(
  address: string,
  name: string,
  previousAddress?: string,
  requestKey?: string | null,
): boolean {
  const target = address.trim()
  if (!isReusableContact(target) || (requestKey != null && !validRequestKey(requestKey))) return false
  const contacts = readContactRecords()
  const previous = contacts.find((contact) => contact.address === (previousAddress ?? target))
  if (requestKey && contacts.some((c) => c.requestKey === requestKey && c.address !== target)) return false
  if (requestKey && previous?.requestKey && previous.requestKey !== requestKey) return false
  const keepGrant = previous?.address === target && (requestKey === undefined || requestKey === previous.requestKey)
  if (previous && !keepGrant && !revokeGrant(previous)) return false
  const seen = [...readRecents(), ...contacts].find((item) => item.address === target)
  const remaining = contacts.filter((contact) => ![target, previousAddress].includes(contact.address))
  const requestGrant = keepGrant ? previous.requestGrant : requestKey ? newRequestId() : undefined
  const next = [
    ...remaining,
    {
      ...previous,
      address: target,
      requestGrant,
      // An unnamed contact still falls back to its address on screen.
      name: name.trim() || undefined,
      sendCount: previous?.sendCount ?? seen?.sendCount ?? 0,
      lastSentAt: previous?.lastSentAt ?? seen?.lastSentAt ?? 0,
    },
  ]
  if (!requestKey || !requestGrant || keepGrant) return writeList(CONTACTS_KEY, next)
  if (!writePermission(GRANT_PREFIX + requestGrant, target)) return false
  const saved =
    writeList(CONTACTS_KEY, next) &&
    writePermission(REQUEST_KEY_PREFIX + requestGrant, requestKey) &&
    readContactRecords().some(
      (c) => c.address === target && c.requestGrant === requestGrant && c.requestKey === requestKey,
    )
  if (!saved) removeGrant(requestGrant)
  return saved
}

export function forgetContact(address: string): boolean {
  const contacts = readContactRecords()
  const target = contacts.find((contact) => contact.address === address)
  if (target && !revokeGrant(target)) return false
  return writeList(
    CONTACTS_KEY,
    contacts.filter((contact) => contact.address !== address),
  )
}

/** Moving a recent into contacts leaves the recent list alone: it is history. */
export function saveRecentAsContact(address: string, name: string): boolean {
  return saveContact(address, name)
}

export function recordSentRecent(address: string | undefined, now = Date.now()): void {
  try {
    const target = address?.trim()
    if (!target || !isReusableContact(target)) return
    const previous = readRecents().find((recent) => recent.address === target)
    writeList(RECENTS_KEY, [
      ...readRecents().filter((recent) => recent.address !== target),
      { ...previous, address: target, sendCount: (previous?.sendCount ?? 0) + 1, lastSentAt: now },
    ])
    // A saved contact mirrors the same send so its stats and ordering stay live.
    const contacts = readList(CONTACTS_KEY)
    if (!contacts.some((contact) => contact.address === target)) return
    writeList(
      CONTACTS_KEY,
      contacts.map((contact) =>
        contact.address === target
          ? {
              ...contact,
              sendCount: Math.max(contact.sendCount, previous?.sendCount ?? 0) + 1,
              lastSentAt: now,
            }
          : contact,
      ),
    )
  } catch {}
}

/** Record a completed send; true when the tick added a contact. A tick for an
 *  earlier recipient adds nothing, so its name never lands on another payee. */
export function rememberSentDestination(
  send: Parameters<typeof sendDestination>[0] & Pick<SendInfo, 'saveAsContact'>,
  now = Date.now(),
): boolean {
  const address = sendDestination(send)
  if (!address) return false
  recordSentRecent(address, now)
  const tick = send.saveAsContact
  if (tick?.address !== address || contactForAddress(address)) return false
  return saveContact(address, tick.name)
}

export function forgetContacts(): void {
  clearRequestKeys()
  for (const key of [CONTACTS_KEY, RECENTS_KEY, SPLIT_KEY]) {
    try {
      localStorage.removeItem(key)
    } catch (err) {
      consoleError(err, 'Failed to clear contacts')
    }
  }
}

export function contactForSend(send: Parameters<typeof sendDestination>[0]): Contact | undefined {
  return readContacts().find((contact) => contact.address === sendDestination(send))
}

export function recentForSend(send: Parameters<typeof sendDestination>[0]): Recent | undefined {
  const target = sendDestination(send)
  return target ? readRecents().find((recent) => recent.address === target) : undefined
}

export function contactAddressForActivity(tx: Tx): string | undefined {
  if (tx.type !== 'sent' || tx.lnSend || tx.assetSwap) return undefined
  if (tx.lnurl?.address) return tx.lnurl.address
  return tx.destination
}

export function contactForAddress(address: string | undefined): Contact | undefined {
  if (!address) return undefined
  return readContacts().find((contact) => contact.address === address)
}

export function contactDisplayNameForAddress(address: string | undefined): string | undefined {
  return contactDisplayName(contactForAddress(address)) || undefined
}

/** Reusable destination for one history row, whether or not it is a contact. */
export function savableActivityAddress(tx: Tx): string | undefined {
  const address = contactAddressForActivity(tx)
  return address && isReusableContact(address) ? address : undefined
}
