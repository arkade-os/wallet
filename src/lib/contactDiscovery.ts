import { createLnurlClient, isLnAddress, toPayRequestUrl, type PayRequest } from '@arkade-os/lnurl-client'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { decodeBip21 } from './bip21'
import type { PaymentRequest, Peer } from './contactRequests'
import { nostrRelayUrls } from './nostr'

export function isContactAddress(address: string): boolean {
  return (
    typeof address === 'string' &&
    address.length <= 254 &&
    /^(?!\.{1,2}@)[a-z0-9._+-]{1,64}@(?!.*\.[0-9]+$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
      address,
    ) &&
    isLnAddress(address)
  )
}

export function contactAddress(input: string) {
  try {
    const address = (input.startsWith('bitcoin:') ? decodeBip21(input).lnUrl : input)?.toLowerCase()
    if (address && isContactAddress(address)) return address
  } catch {
    return
  }
}

export function matchingInbox(value: unknown, network: string) {
  if (!value || typeof value !== 'object') return
  const inbox = value as Record<string, unknown>
  const { pubkey, relays } = inbox
  if (
    inbox.version !== 1 ||
    inbox.network !== network ||
    typeof pubkey !== 'string' ||
    !/^[0-9a-f]{64}$/.test(pubkey) ||
    !Array.isArray(relays) ||
    !relays.length ||
    relays.length > 5 ||
    !relays.every((url) => typeof url === 'string' && url.length <= 200 && url.startsWith('wss://'))
  )
    return
  try {
    secp256k1.Point.fromHex('02' + pubkey)
  } catch {
    return
  }
  // Remote metadata must never cause a connection to an arbitrary relay.
  const shared = nostrRelayUrls.filter((url) => relays.includes(url))
  if (shared.length) return { pubkey, relays: shared }
}

function inboxFor(pay: PayRequest, address: string, network: string) {
  if (!isContactAddress(address) || pay.source.url !== toPayRequestUrl(address).url || pay.tag !== 'payRequest') return
  const callback = new URL(pay.callback)
  if (
    callback.origin !== new URL(pay.source.url).origin ||
    callback.username ||
    callback.password ||
    pay.callback.includes('#') ||
    callback.searchParams.has('payerdata')
  )
    return
  const metadata: unknown = JSON.parse(pay.metadata)
  if (!Array.isArray(metadata)) return
  const ids = metadata.filter((row) => Array.isArray(row) && ['text/identifier', 'text/email'].includes(row[0]))
  if (ids.length !== 1 || ids[0][1] !== address) return
  return matchingInbox((pay as PayRequest & { contactRequests?: unknown }).contactRequests, network)
}

function discoveryClient(signal?: AbortSignal) {
  return createLnurlClient({
    fetchImpl: (url, init) =>
      fetch(url, {
        ...init,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([
          AbortSignal.timeout(12_000),
          ...(signal ? [signal] : []),
          ...(init?.signal ? [init.signal] : []),
        ]),
      }),
  })
}

export async function discoverInbox(address: string, network: string, signal: AbortSignal) {
  if (!isContactAddress(address)) return
  const result = await discoveryClient(signal).resolve(address)
  signal.throwIfAborted()
  return inboxFor(result, address, network)
}

export async function checkInboxes(from: Peer, to: Peer, network: string, signal: AbortSignal) {
  const [sender, recipient] = await Promise.all([
    discoverInbox(from.address, network, signal),
    discoverInbox(to.address, network, signal),
  ])
  if (sender?.pubkey !== from.key || recipient?.pubkey !== to.key) return
  return recipient.relays
}

export function offersPayerIdentifier(pay: PayRequest) {
  const data = (pay as PayRequest & { payerData?: { identifier?: { mandatory?: boolean } } }).payerData
  return data?.identifier?.mandatory === false
}

export function contactPaymentClient(request: PaymentRequest, network: string, identifier?: string) {
  const client = discoveryClient()
  const invoice = client.requestInvoice
  client.requestInvoice = async (pay, options) => {
    const inbox = inboxFor(pay, request.from.address, network)
    if (!inbox || inbox.pubkey !== request.from.key) throw new Error('Contact inbox changed')
    if (identifier === undefined) return invoice(pay, options)
    if (identifier !== request.to.address || !isContactAddress(identifier) || !offersPayerIdentifier(pay))
      throw new Error('Payer identifier unavailable')
    const url = new URL(pay.callback)
    url.searchParams.set('payerdata', JSON.stringify({ identifier }))
    return invoice({ ...pay, callback: url.href }, options)
  }
  return client
}
