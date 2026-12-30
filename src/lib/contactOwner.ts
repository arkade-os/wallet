import { listAddresses, type AddressListEntry } from '@arkade-os/lnurl-client'
import { deriveSessionTokenForIdentity, type ArkadeSigner } from '@arkade-os/lnurl-client/arkade'
import { isContactAddress, matchingInbox } from './contactDiscovery'
import type { ContactSession } from './contactRequests'
import { nostrRelayUrls } from './nostr'
import { configuredLnurlServer } from './receive/lnurlRail'

export type OwnedInbox = {
  address: string
  status: 'off' | 'on' | 'other'
  toggle: () => Promise<void>
}

export async function ownedInboxes(
  identity: ArkadeSigner,
  session: ContactSession,
  signal: AbortSignal,
): Promise<OwnedInbox[]> {
  const server = configuredLnurlServer()
  if (!server) return []
  const { baseUrl, domain } = server
  const root = new URL(baseUrl)
  if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash) return []
  const { network, pubkey } = session
  const relays = nostrRelayUrls.filter((url) => /^wss:\/\/[a-z0-9.-]+$/i.test(url))
  const inbox = { version: 1, network, pubkey, relays }
  const options = (): RequestInit => ({
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
  async function ownerToken() {
    signal.throwIfAborted()
    const token = await deriveSessionTokenForIdentity(identity, domain)
    signal.throwIfAborted()
    return token
  }
  const rows = await listAddresses(baseUrl, await ownerToken(), (url, init) => fetch(url, { ...init, ...options() }))
  signal.throwIfAborted()
  return rows.flatMap((row: AddressListEntry & { contactRequests?: unknown }): OwnedInbox[] => {
    const { handle, lightningAddress: address, contactRequests } = row
    // Older servers omit the field. Only explicit null offers publication.
    if (
      contactRequests === undefined ||
      row.status !== 'active' ||
      row.nameless ||
      row.domain !== domain ||
      row.username !== handle ||
      !address ||
      !isContactAddress(address) ||
      address !== `${handle}@${domain}` ||
      handle === '.' ||
      handle === '..' ||
      (contactRequests === null && !matchingInbox(inbox, network))
    )
      return []
    const publish = contactRequests === null
    return [
      {
        address,
        status: publish ? 'off' : matchingInbox(contactRequests, network)?.pubkey === pubkey ? 'on' : 'other',
        async toggle() {
          const token = await ownerToken()
          const result = await fetch(`${baseUrl}/lnurl/address/${encodeURIComponent(handle)}/contact-requests`, {
            ...options(),
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ domain, contactRequests: publish ? inbox : null }),
          })
          if (!result.ok) throw new Error()
          const saved: { contactRequests?: unknown } = await result.json()
          signal.throwIfAborted()
          if (
            publish ? matchingInbox(saved.contactRequests, network)?.pubkey !== pubkey : saved.contactRequests !== null
          )
            throw new Error()
        },
      },
    ]
  })
}
