import {
  ArkAddress,
  networks,
  selectVirtualCoins,
  SendDeadlineExceededError,
  type ExtendedVirtualCoin,
  type IWallet,
  type NetworkName,
  type OperatorInfo,
} from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { getEventHash, getPublicKey, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure'
import { wrapEvent } from 'nostr-tools/nip59'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { trackContactPayment, withContactsLock } from './contactLock'
import { checkInboxes, contactAddress, discoverInbox, isContactAddress } from './contactDiscovery'
import { readContacts, startInboxLink, validRequestKey, type Contact } from './contacts'
import { nostrRelayUrls, sharedNostrPool } from './nostr'

const day = 86_400
const lifetime = 7 * day
const now = () => Math.floor(Date.now() / 1000)
const requestKind = 7854
export const codePrefix = 'arkade-contact:1:'
export type Peer = { address: string; key: string }
export type PaymentRequest = {
  id: string
  from: Peer
  to: Peer
  amount: number
  note: string
  created: number
}

export function validRequest(amount: number, note: string): boolean {
  return (
    Number.isSafeInteger(amount) &&
    amount > 0 &&
    amount <= 2_100_000_000_000_000 &&
    typeof note === 'string' &&
    note.length <= 120 &&
    !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(note)
  )
}

export function contactForRequest(contacts: Contact[], peer: Peer) {
  return contacts.find(
    (c) => c.requestKey === peer.key && (c.address === peer.address || contactAddress(c.address) === peer.address),
  )
}

function grantFor(peer: Peer) {
  const grant = contactForRequest(readContacts(), peer)?.requestGrant
  if (!grant) throw new RequestUnavailableError()
  return grant
}

export function peerFor(
  contact: Pick<Contact, 'address' | 'requestKey'>,
  own: Peer,
  network: string,
): Peer | undefined {
  try {
    const { address, requestKey: key } = contact
    if (!validRequestKey(key) || key === own.key || address === own.address) return
    secp256k1.Point.fromHex('02' + key)
    if (isContactAddress(own.address)) {
      const handle = contactAddress(address)
      return handle && handle !== own.address ? { address: handle, key } : undefined
    }
    const mine = ArkAddress.decode(own.address)
    const other = ArkAddress.decode(address)
    if (
      other.encode() !== address ||
      other.version !== 0 ||
      other.hrp !== mine.hrp ||
      other.hrp !== networks[network as NetworkName].hrp ||
      hex.encode(other.serverPubKey) !== hex.encode(mine.serverPubKey)
    )
      return
    return { address, key }
  } catch {
    return
  }
}

export function parseContactCode(input: string, own: Peer, network: string) {
  if (isContactAddress(own.address) || !input.startsWith(codePrefix) || input.length > 256) return
  const parts = input.slice(codePrefix.length).split(':')
  if (parts.length !== 3 || parts[0] !== network) return
  return peerFor({ address: parts[1], requestKey: parts[2] }, own, network)
}

export function requestCode(own: Peer, network: string) {
  return [codePrefix + network, own.address, own.key].join(':')
}

function decrypt(event: Event, key: Uint8Array) {
  return JSON.parse(nip44.decrypt(event.content, nip44.utils.getConversationKey(key, event.pubkey)))
}

function addressed(tags: string[][], key: string) {
  return tags.length === 1 && tags[0].length === 2 && tags[0][0] === 'p' && tags[0][1] === key
}

export const requestDeadline = (request: PaymentRequest) => request.created + lifetime

export function liveRequest(request: PaymentRequest) {
  return Number.isSafeInteger(request.created) && request.created > now() - lifetime && request.created <= now() + 120
}

export function createContactSession(secret: Uint8Array, network: string) {
  const key = hmac(sha256, secret, new TextEncoder().encode('arkade-wallet/contact-requests/v1/' + network))
  const pubkey = getPublicKey(key)
  const controller = new AbortController()
  const { signal } = controller
  const nextPublish = new Map<string, number>()
  const retryAfterMs = (recipient: string) => Math.max(0, (nextPublish.get(recipient) ?? 0) - performance.now())

  function encode(own: string, to: Peer, amount: number, note: string) {
    signal.throwIfAborted()
    const from = { address: own, key: pubkey }
    if (!validRequest(amount, note) || !peerFor({ address: to.address, requestKey: to.key }, from, network))
      throw new Error('Invalid request')
    return wrapEvent(
      {
        kind: requestKind,
        created_at: now(),
        tags: [['p', to.key]],
        content: JSON.stringify({
          type: 'arkade-payment-request',
          version: isContactAddress(own) ? 2 : 1,
          network,
          address: own,
          to: to.address,
          amount,
          note,
          nonce: crypto.randomUUID(),
        }),
      },
      key,
      to.key,
    )
  }

  function decode(event: Event, own: string, contacts: Contact[], inbox?: string): PaymentRequest | undefined {
    try {
      if (
        signal.aborted ||
        event.kind !== 1059 ||
        event.content.length > 8192 ||
        !addressed(event.tags, pubkey) ||
        !verifyEvent(structuredClone(event))
      )
        return
      const seal: Event = decrypt(event, key)
      if (
        seal.kind !== 13 ||
        seal.tags.length ||
        (!inbox && !contacts.some((c) => c.requestKey === seal.pubkey)) ||
        !verifyEvent(seal)
      )
        return
      const rumor: UnsignedEvent & { id: string } = decrypt(seal, key)
      if (
        rumor.kind !== requestKind ||
        rumor.pubkey !== seal.pubkey ||
        !addressed(rumor.tags, pubkey) ||
        getEventHash(rumor) !== rumor.id
      )
        return
      const data = JSON.parse(rumor.content)
      const destination = data.version === 2 ? inbox : data.version === 1 ? own : undefined
      if (
        data.type !== 'arkade-payment-request' ||
        !destination ||
        data.network !== network ||
        data.to !== destination ||
        !validRequest(data.amount, data.note)
      )
        return
      const from = { key: seal.pubkey, address: data.address }
      const to = { key: pubkey, address: destination }
      const contact = contactForRequest(contacts, from)
      if (data.version === 2) {
        if (
          !isContactAddress(destination) ||
          !isContactAddress(data.address) ||
          data.address === destination ||
          seal.pubkey === pubkey ||
          (!contact && blockedSender(to.key, from.key))
        )
          return
        if (!contact && contacts.some((c) => c.requestKey === from.key || contactAddress(c.address) === from.address))
          return
      } else if (!contact || !peerFor(contact, to, network)) return
      const request = { id: rumor.id, from, to, amount: data.amount, note: data.note, created: rumor.created_at }
      if (liveRequest(request)) return request
    } catch {
      /* Ignore malformed or unrelated envelopes. */
    }
  }

  return {
    pubkey,
    network,
    signal,
    encode,
    decode,
    retryAfterMs,
    async publish(own: string, to: Peer, amount: number, note: string, grant: string) {
      signal.throwIfAborted()
      if (grantFor(to) !== grant) throw new RequestUnavailableError()
      if (retryAfterMs(to.key)) return false
      const event = encode(own, to, amount, note)
      // Start before contacting relays. A missing acknowledgement doesn't rule out delivery.
      nextPublish.set(to.key, performance.now() + 10_000)
      const relays = isContactAddress(own)
        ? await checkInboxes({ address: own, key: pubkey }, to, network, signal)
        : nostrRelayUrls
      if (!relays) throw new RequestUnavailableError()
      await publishRequest(event, signal, to, grant, relays)
      return true
    },
    close() {
      controller.abort()
      nextPublish.clear()
      key.fill(0)
    },
  }
}

export type ContactSession = ReturnType<typeof createContactSession>

export async function linkInbox(
  session: ContactSession,
  own: string,
  target: Contact | PaymentRequest,
  signal: AbortSignal,
) {
  const request = 'from' in target ? target : undefined
  const contact = 'address' in target ? target : undefined
  const address = 'from' in target ? target.from.address : contactAddress(target.address)
  if (
    !address ||
    !isContactAddress(own) ||
    address === own ||
    (request && (request.to.key !== session.pubkey || request.to.address !== own))
  )
    return false
  const active = () =>
    !signal.aborted &&
    !session.signal.aborted &&
    (!request || (liveRequest(request) && !decision(request) && !blockedSender(session.pubkey, request.from.key)))
  const save = startInboxLink(active)
  if (!save || !active()) return false
  const [ours, theirs] = await Promise.all([
    discoverInbox(own, session.network, signal),
    discoverInbox(address, session.network, signal),
  ])
  if (
    ours?.pubkey !== session.pubkey ||
    !theirs ||
    theirs.pubkey === session.pubkey ||
    (request && theirs.pubkey !== request.from.key)
  )
    return false
  return save(contact?.address ?? address, theirs.pubkey, contact)
}

export function listenForRequests(
  session: ContactSession,
  address: string,
  contacts: Contact[],
  receive: (request: PaymentRequest) => void,
  unavailable: (reason: 'offline' | 'partial') => void,
  inbox?: string,
) {
  const pool = sharedNostrPool()
  const since = now() - lifetime - 2 * day
  const limit = 200
  const maxPages = 5
  const maxWait = 12_000
  const seen = new Set<string>()
  const subscriptions = new Set<() => void>()
  let liveRelays = nostrRelayUrls.length

  function readPage(url: string, page: number, until?: number) {
    let oldest = Infinity
    let count = 0
    let ended = false
    const deadline = Date.now() + maxWait
    const stop = () => {
      if (subscriptions.delete(stop)) sub.close()
    }
    subscriptions.add(stop)
    const sub = pool.subscribe(
      [url],
      { kinds: [1059], '#p': [session.pubkey], since, until, limit },
      {
        maxWait,
        onevent(event) {
          if (!subscriptions.has(stop) || (ended && page > 0)) return
          if (!ended) {
            if (++count > limit) return
            oldest = Math.min(oldest, event.created_at)
            if (seen.has(event.id)) return
            seen.add(event.id)
          }
          const request = session.decode(event, address, contacts, inbox)
          if (request) receive(request)
        },
        oneose() {
          ended = true
          // The pool also emits EOSE immediately before reporting a closed relay.
          queueMicrotask(() => {
            if (!subscriptions.has(stop)) return
            if (page > 0) stop()
            if (Date.now() >= deadline || count > limit) unavailable('partial')
            if (!count) return
            // Nostr timestamps have second precision. Overlap a full page, but don't loop on a saturated second.
            const saturated = count >= limit && oldest === until
            if (saturated) unavailable('partial')
            const next = count >= limit && !saturated ? oldest : oldest - 1
            if (next < since) return
            if (page + 1 >= maxPages) return unavailable('partial')
            readPage(url, page + 1, next)
          })
        },
        onclose() {
          if (!subscriptions.delete(stop)) return
          unavailable(page === 0 && --liveRelays === 0 ? 'offline' : 'partial')
        },
      },
    )
  }

  const close = () => {
    for (const stop of subscriptions) stop()
  }
  if (session.signal.aborted) return close
  session.signal.addEventListener('abort', close, { once: true })
  for (const url of nostrRelayUrls) readPage(url, 0)
  return () => {
    session.signal.removeEventListener('abort', close)
    close()
  }
}

async function publishRequest(event: Event, signal: AbortSignal, to: Peer, grant: string, relays: readonly string[]) {
  const pool = sharedNostrPool()
  const deadline = performance.now() + 10_000
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.any(
        relays.map(async (url) => {
          if (pool.allowConnectingToRelay?.(url, ['write', event]) === false) throw new Error('Relay disabled')
          const relay = await pool.ensureRelay(url, { connectionTimeout: 8000 })
          // Hand off while the permission is current. Release the lock before waiting for a relay acknowledgement.
          const { accepted } = await withContactsLock(
            () => {
              signal.throwIfAborted()
              if (performance.now() >= deadline || grantFor(to) !== grant) throw new RequestUnavailableError()
              return {
                accepted: relay.publish(event).then(
                  () => true,
                  () => false,
                ),
              }
            },
            { readOnly: true },
          )
          if (!(await accepted)) throw new Error('Relay rejected request')
        }),
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Publish timeout')), 10000)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

type Decision = 'declined' | 'submitted' | 'paid'
type RequestHistory = Record<string, { state: Decision; expires: number; txid?: string }>
export class RequestUnavailableError extends Error {
  constructor(readonly reason = 'requests.unavailable') {
    super(reason)
  }
}
export class RequestHistoryError extends Error {}
export class RequestChangeError extends Error {}

const journal = (r: PaymentRequest) => 'contacts.requests.v1.' + r.to.key
function decisions(r: PaymentRequest): RequestHistory {
  let records: RequestHistory
  try {
    records = JSON.parse(localStorage.getItem(journal(r)) ?? '{}')
  } catch {
    throw new RequestHistoryError()
  }
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new RequestHistoryError()
  const record = records[r.id]
  if (
    record !== undefined &&
    (!Number.isSafeInteger(record?.expires) || !['declined', 'submitted', 'paid'].includes(record.state))
  )
    throw new RequestHistoryError()
  return records
}

export function decision(
  r: PaymentRequest,
  confirmed?: (txid: string) => boolean,
): Decision | 'historyUnavailable' | undefined {
  try {
    const record = decisions(r)[r.id]
    if (record?.state === 'submitted' && record.txid && confirmed?.(record.txid)) return 'paid'
    return record?.state
  } catch {
    return 'historyUnavailable'
  }
}

function recordDecision(r: PaymentRequest, state: 'declined' | 'submitted', session: ContactSession, grant?: string) {
  const records = decisions(r)
  if (
    session.signal.aborted ||
    session.pubkey !== r.to.key ||
    !liveRequest(r) ||
    (state === 'submitted' && (!grant || grantFor(r.from) !== grant)) ||
    records[r.id]
  )
    throw new RequestUnavailableError()
  for (const id of Object.keys(records)) {
    const expires = records[id]?.expires
    if (Number.isSafeInteger(expires) && expires < now()) delete records[id]
  }
  records[r.id] = { state, expires: requestDeadline(r) }
  try {
    localStorage.setItem(journal(r), JSON.stringify(records))
  } catch {
    throw new RequestHistoryError()
  }
}

async function trackJournal() {
  if (!navigator.locks?.request) throw new RequestUnavailableError()
  let current: (() => boolean) | undefined
  try {
    if (window.indexedDB) current = await trackContactPayment()
  } catch {
    throw new RequestHistoryError()
  }
  if (!current) throw new RequestHistoryError()
  return current
}

async function updateJournal(current: () => boolean, write: () => void) {
  if (!current()) throw new RequestUnavailableError()
  try {
    await withContactsLock(() => {
      if (!current()) throw new RequestUnavailableError()
      write()
    })
  } catch (error) {
    if (error instanceof RequestUnavailableError) throw error
    throw new RequestHistoryError()
  }
}

export const blockedPrefix = 'contacts.blocked.v1.'
const blockKey = (inbox: string, sender: string) => blockedPrefix + inbox + '.' + sender

export function blockedSender(inbox: string, sender: string): boolean | 'historyUnavailable' {
  try {
    return localStorage.getItem(blockKey(inbox, sender)) !== null
  } catch {
    return 'historyUnavailable'
  }
}

export async function declineRequest(r: PaymentRequest, session: ContactSession, block = false) {
  const grant = !isContactAddress(r.to.address) ? grantFor(r.from) : undefined
  const current = await trackJournal()
  return navigator.locks.request(journal(r), () =>
    updateJournal(current, () => {
      if (grant && grantFor(r.from) !== grant) throw new RequestUnavailableError()
      const key = blockKey(r.to.key, r.from.key)
      if (grant || contactForRequest(readContacts(), r.from)) {
        if (block) throw new RequestUnavailableError()
      } else if (localStorage.getItem(key) !== null) throw new RequestUnavailableError()
      if (!block) return recordDecision(r, 'declined', session)
      localStorage.setItem(key, '1')
      try {
        recordDecision(r, 'declined', session)
      } catch (error) {
        localStorage.removeItem(key)
        throw error
      }
    }),
  )
}

export async function payLnurlRequest(
  r: PaymentRequest,
  session: ContactSession,
  send: () => Promise<string | void>,
  validate?: () => boolean,
  arkade?: { wallet: Pick<IWallet, 'getSpendableVtxos'>; limits: RequestLimits },
): Promise<string | void> {
  const grant = grantFor(r.from)
  const current = await trackJournal()
  return navigator.locks.request(journal(r), async () => {
    if (
      session.signal.aborted ||
      session.pubkey !== r.to.key ||
      decision(r) ||
      !liveRequest(r) ||
      !validRequest(r.amount, r.note) ||
      !isContactAddress(r.to.address) ||
      !isContactAddress(r.from.address) ||
      r.from.key === r.to.key ||
      r.from.address === r.to.address
    )
      throw new RequestUnavailableError()
    const active = await checkInboxes(r.from, r.to, session.network, session.signal).catch(() => undefined)
    if (!active) throw new RequestUnavailableError()
    if (arkade) await checkArkadeFunds(arkade.wallet, r.amount, arkade.limits)
    await updateJournal(current, () => {
      if (validate && !validate()) throw new RequestUnavailableError()
      recordDecision(r, 'submitted', session, grant)
    })
    if (!current() || session.signal.aborted || !liveRequest(r) || (validate && !validate())) {
      await updateJournal(current, () => finishSubmission(r, false))
      throw new RequestUnavailableError()
    }
    let txid: string | void
    try {
      txid = await send()
    } catch (error) {
      if (arkade && refusedBeforeSubmission(error)) await updateJournal(current, () => finishSubmission(r, false))
      throw error
    }
    if (txid) {
      try {
        await updateJournal(current, () => {
          const records = decisions(r)
          if (records[r.id]?.state !== 'submitted') return
          records[r.id].txid = txid
          localStorage.setItem(journal(r), JSON.stringify(records))
        })
      } catch {
        console.error('Could not link the submitted request to Activity')
      }
    }
    return txid
  })
}

function finishSubmission(r: PaymentRequest, paid: boolean) {
  // Reset can clear the journal mid-send. Never recreate it or require renewed consent to record a receipt.
  const records = decisions(r)
  if (records[r.id]?.state !== 'submitted') return
  if (paid) records[r.id].state = 'paid'
  else delete records[r.id]
  localStorage.setItem(journal(r), JSON.stringify(records))
}

type RequestLimits = Pick<OperatorInfo, 'dust' | 'vtxoMinAmount' | 'vtxoMaxAmount'>

// A generic worker error can follow a successful submission. Only these refusals precede it.
function refusedBeforeSubmission(error: unknown) {
  return error instanceof SendDeadlineExceededError || (error instanceof Error && error.name === 'VtxoReservedError')
}

// Bitcoin-only outputs can be below dust. The operator sets their allowed range separately.
export function requestAmountError(amount: number, limits: RequestLimits) {
  if (limits.vtxoMaxAmount === 0n) return 'send.sendingOffchainNotAllowed'
  const sats = BigInt(amount)
  if (sats < limits.vtxoMinAmount) return 'send.amountBelowMin'
  if (limits.vtxoMaxAmount >= 0n && sats > limits.vtxoMaxAmount) return 'send.amountAboveMax'
}

// The worker reports an impossible change output as a generic send error. Check before reserving,
// without pinning inputs or bypassing the worker's own selection and spendability checks.
async function checkArkadeFunds(wallet: Pick<IWallet, 'getSpendableVtxos'>, amount: number, limits: RequestLimits) {
  const amountError = requestAmountError(amount, limits)
  if (amountError) throw new RequestUnavailableError(amountError)
  const coins = await wallet.getSpendableVtxos({
    withRecoverable: false,
    genericallySpendableOnly: true,
    requireSynced: true,
  })
  const dust = Number(limits.dust)
  const minimum = Number(limits.vtxoMinAmount ?? 0n)
  const plain = (coin: ExtendedVirtualCoin) => !coin.assets?.length
  const { inputs, changeAmount } = selectVirtualCoins(coins, Math.max(amount, dust))
  if (amount >= dust && changeAmount === 0n && inputs.every(plain)) return

  const availableChange = coins.reduce((sum, coin) => sum + coin.value, 0) - amount
  if (availableChange >= Math.max(minimum, dust)) return
  // Only an asset-free change output can be below dust.
  if (availableChange >= minimum && selectVirtualCoins(coins, Math.max(dust, amount + minimum)).inputs.every(plain))
    return

  // SDK 0.5.24 can still choose an exact single input or pair when it cannot make change.
  const values = new Set<number>([0])
  for (const coin of coins) {
    if (!plain(coin)) continue
    if (values.has(amount - coin.value)) return
    values.add(coin.value)
  }
  throw new RequestChangeError()
}

export async function payRequest(
  r: PaymentRequest,
  session: ContactSession,
  wallet: Pick<IWallet, 'getAddress' | 'getSpendableVtxos' | 'send'>,
  limits: RequestLimits,
): Promise<string> {
  if (isContactAddress(r.from.address) || isContactAddress(r.to.address)) throw new RequestUnavailableError()
  const grant = grantFor(r.from)
  const current = await trackJournal()
  return navigator.locks.request(journal(r), async () => {
    if (session.signal.aborted || session.pubkey !== r.to.key || decision(r)) throw new RequestUnavailableError()
    await checkArkadeFunds(wallet, r.amount, limits)
    if (r.to.address !== (await wallet.getAddress())) throw new RequestUnavailableError()
    await updateJournal(current, () => recordDecision(r, 'submitted', session, grant))
    let txid: string
    try {
      txid = await wallet.send({
        recipients: [{ address: r.from.address, amount: r.amount }],
        maxChangeFee: 0,
        validUntil: requestDeadline(r),
      })
    } catch (error) {
      if (refusedBeforeSubmission(error)) await updateJournal(current, () => finishSubmission(r, false))
      throw error
    }
    if (txid) {
      try {
        await updateJournal(current, () => finishSubmission(r, true))
      } catch {
        console.error('Payment succeeded but its contact request status could not be saved')
      }
    }
    return txid
  })
}
