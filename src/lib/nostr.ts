import { finalizeEvent, getPublicKey, nip44, SimplePool, UnsignedEvent, Event, verifyEvent } from 'nostr-tools'
import { EncryptedDirectMessage } from 'nostr-tools/kinds'
import { consoleError } from './logs'

/** A loaded event, with the local time it arrived at (seconds). */
export type BackupEvent = Event & { receivedAt: number }

const nostrAppName = 'arkade_backup'
const defaultRelays = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nostr.arkade.sh']
const relays = import.meta.env.VITE_NOSTR_RELAY_URL ? [import.meta.env.VITE_NOSTR_RELAY_URL] : defaultRelays
export const nostrRelayUrls: readonly string[] = relays

let sharedPool: SimplePool | undefined

/**
 * The app's one Nostr connection pool, lent to every Nostr reader and writer:
 * solver-card discovery, backup save/restore, and the card detail view. The
 * pool is never closed for the app lifetime - closing and reopening one per
 * read races the socket lifecycle, and the teardown send rejects detached
 * into the console. Readers only ever close their own subscription.
 */
export const sharedNostrPool = (): SimplePool => {
  if (!sharedPool) sharedPool = new SimplePool({})
  return sharedPool
}

export class NostrStorage {
  private seckey: Uint8Array | null
  private pubkey: string
  private relays: string[]
  private pool: SimplePool

  publicKey() {
    return this.pubkey
  }

  secretKey(): Uint8Array {
    if (!this.seckey) throw new Error('Secret key is required for encryption')
    return this.seckey
  }

  /**
   * Initialize NostrStorage with either a secret key or public key
   */
  constructor(seckey?: Uint8Array, pool?: SimplePool) {
    if (!seckey) throw new Error('Secret key must be provided')
    this.pubkey = getPublicKey(seckey)
    this.pool = pool ?? sharedNostrPool()
    this.seckey = seckey
    this.relays = relays
  }

  /**
   * Save a message to Nostr encrypted with nip44
   * @param payload data to save
   */
  async save(payload: string): Promise<void> {
    const sk = this.seckey!
    const pk = this.pubkey!

    const event: UnsignedEvent = {
      kind: EncryptedDirectMessage,
      tags: [
        ['p', this.pubkey],
        ['t', nostrAppName],
      ],
      created_at: Math.floor(Date.now() / 1000),
      content: this.encryptData(payload, sk),
      pubkey: pk,
    }

    const signedEvent = finalizeEvent(event, sk)

    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        // pool.publish fulfills connection failures as strings, indistinguishable from relay OK messages.
        Promise.any(
          this.relays.map(async (url) => {
            if (this.pool.allowConnectingToRelay?.(url, ['write', signedEvent]) === false) {
              throw new Error(`Connection to ${url} was denied`)
            }
            const relay = await this.pool.ensureRelay(url, { connectionTimeout: 10_000 })
            return relay.publish(signedEvent)
          }),
        ),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Publish timeout')), 10000)
        }),
      ])
      console.log('Message published to Nostr successfully')
    } catch (error) {
      console.error('Failed to publish to Nostr:', error)
      throw error
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }

  /**
   * Load last message from Nostr
   * @returns the decrypted message
   */
  async load(): Promise<BackupEvent[]> {
    const self = this
    const events: BackupEvent[] = []
    let timeoutHandler: ReturnType<typeof setTimeout>

    if (!this.seckey) throw new Error('Secret key is required for loading data')

    return Promise.race([
      new Promise<BackupEvent[]>((resolve) => {
        const sub = this.pool.subscribeMany(
          this.relays,
          { kinds: [4], '#p': [this.pubkey], '#t': [nostrAppName] },
          {
            onevent(event: Event) {
              if (event.pubkey !== self.pubkey) {
                consoleError('Received nostr event from wrong pubkey')
                return
              }
              // relays are not trusted to have checked the signature themselves
              if (!verifyEvent(event)) {
                consoleError(new Error(`Invalid signature on event ${event.id}`), 'Skipped event')
                return
              }
              try {
                const content = self.decryptEvent(event)
                events.push({ ...event, content, receivedAt: Math.floor(Date.now() / 1000) })
              } catch (error) {
                consoleError(error, 'Failed to decrypt event')
              }
            },
            oneose() {
              sub.close()
              if (timeoutHandler) clearTimeout(timeoutHandler)
              resolve(events)
            },
          },
        )
      }),
      new Promise<BackupEvent[]>((resolve) => {
        timeoutHandler = setTimeout(() => {
          consoleError(new Error('Load timeout'), 'Failed to load backup data')
          resolve([])
        }, 10000)
      }),
    ])
  }

  /**
   * Encrypt data with nip44
   * @param data the message to encrypt
   * @param seckey the ephemeral secret key
   * @returns data encrypted with nip44
   */
  private encryptData(data: string, seckey: Uint8Array): string {
    const key = nip44.getConversationKey(seckey, this.pubkey)
    return nip44.encrypt(data, key)
  }

  /**
   *
   * @param event event to decrypt
   * @returns string encrypted in the event
   */
  private decryptEvent(event: Event): string {
    if (!this.seckey) throw new Error('Secret key is required for decryption')
    const { content, pubkey } = event
    const key = nip44.getConversationKey(this.seckey, pubkey)
    return nip44.decrypt(content, key)
  }
}
