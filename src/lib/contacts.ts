import { isValidArkAddress } from '@arkade-os/sdk'
import { isValidLnUrl } from '@arkade-os/lnurl-client'
import { isBTCAddress } from './address'
import { decodeBip21 } from './bip21'
import {
  contactGeneration,
  contactVersion,
  type ContactVersion,
  sameContactGeneration,
  withContactsLock,
} from './contactLock'
import { newRequestId } from './requestId'
import { getStorageItem, readWalletFromStorage } from './storage'
import type { SendInfo } from '../providers/flow'
import type { Tx } from './types'

export interface Contact {
  address: string
  requestKey?: string
  requestGrant?: string
  name?: string
  sendCount: number
  lastSentAt: number
}

/** A payee seen in history, never a contact until the user saves it. */
export type Recent = Omit<Contact, 'name' | 'requestKey' | 'requestGrant'>

export const CONTACTS_KEY = 'contacts'
export const REQUEST_KEY_PREFIX = 'contacts.requestKey.v1.'
export const GRANT_PREFIX = 'contacts.requestGrant.v1.'
const RECENTS_KEY = 'recents'
const SPLIT_KEY = 'contacts.split.v1'

export const validRequestKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)

// The address binding exists before the list write. Forget can cancel it even while the key write is pending.
function permissionFor({ address, requestGrant }: Contact) {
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

function storageFailure(error?: unknown): false {
  // The wallet logger writes to the same storage, and browser error messages can include the key.
  const full = error instanceof DOMException && error.name === 'QuotaExceededError'
  console.error(full ? 'Contact storage quota exceeded' : 'Failed to update contact storage')
  return false
}

function writeVerified(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return localStorage.getItem(key) === value || storageFailure()
  } catch (error) {
    return storageFailure(error)
  }
}

function removeGrant(id: string) {
  const unbound = writeVerified(GRANT_PREFIX + id, null)
  const removed = writeVerified(REQUEST_KEY_PREFIX + id, null)
  return unbound && removed
}

function revokeGrants(address: string) {
  let revoked = true
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(GRANT_PREFIX) || localStorage.getItem(key) !== address) continue
    if (!removeGrant(key.slice(GRANT_PREFIX.length))) revoked = false
  }
  return writeVerified(REQUEST_KEY_PREFIX + address, null) && revoked
}

function clearRequestKeys(): boolean {
  let cleared = true
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(REQUEST_KEY_PREFIX) && !key.startsWith(GRANT_PREFIX)) continue
    if (!writeVerified(key, null)) cleared = false
  }
  return cleared
}

const byLastSent = (a: Recent, b: Recent) => b.lastSentAt - a.lastSentAt || a.address.localeCompare(b.address)

const readList = (key: string, snapshot?: string | null): Contact[] => {
  const stored: unknown = snapshot === undefined ? getStorageItem(key, [], JSON.parse) : JSON.parse(snapshot ?? '[]')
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
    .sort(byLastSent)
}

const writeList = (key: string, list: Contact[]): boolean =>
  writeVerified(key, JSON.stringify(list.map((item) => ({ ...item, requestKey: undefined }))))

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

function contactWriter<Args extends unknown[]>(
  write: (...args: Args) => boolean,
  restore?: { version: ContactVersion; active: () => boolean },
) {
  return async (...args: Args): Promise<boolean> => {
    const owner = readWalletFromStorage()?.pubkey
    try {
      const generation = contactGeneration()
      return await withContactsLock(
        () => {
          if (owner !== readWalletFromStorage()?.pubkey || (restore && !restore.active())) return false
          if (!sameContactGeneration(generation)) return false
          if (!splitMigrated()) {
            if (!migrateUnnamed(legacyRecents())) return false
            localStorage.setItem(SPLIT_KEY, '1')
          }
          return write(...args)
        },
        { version: restore?.version },
      )
    } catch (error) {
      return storageFailure(error)
    }
  }
}

export function readContacts(): Contact[] {
  const split = splitMigrated()
  const contacts = readList(CONTACTS_KEY).filter((c) => split || c.name?.trim())
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { requestKey } of contacts) {
    if (!requestKey) continue
    if (seen.has(requestKey)) duplicates.add(requestKey)
    seen.add(requestKey)
  }
  return contacts.map(({ address, name, sendCount, lastSentAt, requestKey, requestGrant }) => ({
    address,
    name,
    sendCount,
    lastSentAt,
    requestGrant,
    requestKey: requestKey && !duplicates.has(requestKey) ? requestKey : undefined,
  }))
}

/** Replaces the address book without request permissions. Use saveContact for edits. */
export const saveContacts = contactWriter((contacts: Contact[]) => replaceContacts(contacts, true))

// Backups can outlive a revocation. Only a locally verified code enables requests.
export function withoutRequestKeys(contacts: Contact[]) {
  return contacts.map((contact) => ({ ...contact, requestKey: undefined, requestGrant: undefined }))
}

function replaceContacts(contacts: Contact[], split: boolean): boolean {
  if (!clearRequestKeys() || !writeList(CONTACTS_KEY, withoutRequestKeys(contacts))) return false
  const unnamed = split ? [] : contacts.filter((contact) => !contact.name?.trim())
  return !unnamed.length || migrateUnnamed(unnamed)
}
export function startContactRestore(active: () => boolean) {
  const owner = readWalletFromStorage()?.pubkey
  const version = contactVersion()
  if (!version) return
  return contactWriter(replaceContacts, {
    version,
    active: () => active() && owner === readWalletFromStorage()?.pubkey,
  })
}

const splitMigrated = (): boolean => {
  try {
    return localStorage.getItem(SPLIT_KEY) === '1'
  } catch {
    return false
  }
}

// Show the pre-split history immediately. Only the next locked writer persists the migration.
const legacyRecents = () => readList(CONTACTS_KEY).filter((c) => !c.name?.trim())

const mergeRecents = (unnamed: Contact[]): Recent[] => {
  const merged = readList(RECENTS_KEY)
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
  return merged.sort(byLastSent)
}

const migrateUnnamed = (unnamed: Contact[]): boolean => {
  if (!unnamed.length) return true
  const recentsSaved = writeList(RECENTS_KEY, mergeRecents(unnamed))
  if (!recentsSaved) return false // don't remove from contacts if recents didn't land
  return writeList(
    CONTACTS_KEY,
    readList(CONTACTS_KEY).filter((c) => c.name?.trim()),
  )
}

export function readRecents(): Recent[] {
  return splitMigrated() ? readList(RECENTS_KEY) : mergeRecents(legacyRecents())
}

function save(
  address: string,
  name: string,
  previousAddress?: string,
  requestKey?: string | null,
  reviewedGrant?: string | null,
  invitation = false,
): boolean {
  const target = address.trim()
  if (!isReusableContact(target) || (requestKey != null && !validRequestKey(requestKey))) return false
  const book = invitation ? localStorage.getItem(CONTACTS_KEY) : undefined
  const contacts = readList(CONTACTS_KEY, book)
  const previous = contacts.find((contact) => contact.address === (previousAddress ?? target))
  if (invitation && previous) return false
  if (reviewedGrant !== undefined) {
    const changesPermission = previousAddress !== target || requestKey !== undefined
    if (!previous || (changesPermission && (previous.requestGrant ?? null) !== reviewedGrant)) return false
  }
  if (previousAddress && previousAddress !== target && contacts.some((c) => c.address === target)) return false
  if (requestKey && contacts.some((c) => c.requestKey === requestKey && c.address !== target)) return false
  if (requestKey && previous?.requestKey && previous.requestKey !== requestKey) return false
  const keepGrant = previous?.address === target && (requestKey === undefined || requestKey === previous.requestKey)
  if (!keepGrant && !revokeGrants(previousAddress ?? target)) return false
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
  if (!writeVerified(GRANT_PREFIX + requestGrant, target)) return false
  const writeKey = () => writeVerified(REQUEST_KEY_PREFIX + requestGrant, requestKey)
  // A plain contact hides its invitation, so publish that row only after the key is durable.
  const written = invitation
    ? writeKey() &&
      contactVersion()?.book === book &&
      getStorageItem(GRANT_PREFIX + requestGrant, undefined, (value) => value) === target &&
      writeList(CONTACTS_KEY, next)
    : writeList(CONTACTS_KEY, next) && writeKey()
  const matches = written ? readList(CONTACTS_KEY).filter((c) => c.requestKey === requestKey) : []
  const saved = matches.length === 1 && matches[0].address === target && matches[0].requestGrant === requestGrant
  if (!saved) removeGrant(requestGrant)
  return saved
}

export const saveContact = contactWriter(save)
export function startInboxLink(active: () => boolean) {
  const version = contactVersion()
  const owner = readWalletFromStorage()?.pubkey
  if (!version) return
  return contactWriter(
    (address: string, key: string, contact?: Contact) => {
      if (owner !== readWalletFromStorage()?.pubkey || !active()) return false
      return save(
        address,
        contact?.name ?? '',
        contact?.address,
        key,
        contact ? (contact.requestGrant ?? null) : undefined,
        !contact,
      )
    },
    { version, active },
  )
}
export const saveNewContact = contactWriter(
  (address: string, name: string, signal?: AbortSignal) =>
    !signal?.aborted && !contactForAddress(address.trim()) && save(address, name),
)
export const forgetContact = contactWriter((address: string) => {
  if (!revokeGrants(address)) return false
  return writeList(
    CONTACTS_KEY,
    readList(CONTACTS_KEY).filter((contact) => contact.address !== address),
  )
})

/** Moving a recent into contacts leaves the recent list alone: it is history. */
export function saveRecentAsContact(address: string, name: string) {
  return saveContact(address, name)
}

function recordRecent(address: string | undefined, now = Date.now()): boolean {
  const target = address?.trim()
  if (!target || !isReusableContact(target)) return false
  const recents = readRecents()
  const previous = recents.find((recent) => recent.address === target)
  const saved = writeList(RECENTS_KEY, [
    ...recents.filter((recent) => recent.address !== target),
    { ...previous, address: target, sendCount: (previous?.sendCount ?? 0) + 1, lastSentAt: now },
  ])
  // A saved contact mirrors the same send so its stats and ordering stay live.
  const contacts = readList(CONTACTS_KEY)
  if (!contacts.some((contact) => contact.address === target)) return saved
  return (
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
    ) && saved
  )
}

export const recordSentRecent = contactWriter(recordRecent)

/** Record a completed send; true when the tick added a contact. A tick for an
 *  earlier recipient adds nothing, so its name never lands on another payee. */
export const rememberSentDestination = contactWriter(
  (
    send: Parameters<typeof sendDestination>[0] & Pick<SendInfo, 'saveAsContact'>,
    now: number = Date.now(),
    signal?: AbortSignal,
  ): boolean => {
    const address = sendDestination(send)
    if (!address || signal?.aborted) return false
    recordRecent(address, now)
    const tick = send.saveAsContact
    if (tick?.address !== address || contactForAddress(address)) return false
    return save(address, tick.name)
  },
)

export const forgetContacts = contactWriter(() => {
  if (!clearRequestKeys()) return false
  for (const key of [CONTACTS_KEY, RECENTS_KEY, SPLIT_KEY]) {
    localStorage.removeItem(key)
  }
  return true
})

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
