import type { ExtendedVirtualCoin, Identity } from '@arkade-os/sdk'
import { ClientErrorCode, TaxiError } from '@arkade-taxi/client'
import { CollectSent, claimKey, guardedClaimIdentity, heldCoin, isFreeHeld } from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
import { getStorageItem, setStorageItemSafely } from './storage'
import { readTaxiInputReservations, reserveTaxiInputs } from './taxiInputReservations'

export type HeldEntry = Parameters<typeof isFreeHeld>[0]
type Outpoint = { txid: string; vout: number }
type Reservation = Awaited<ReturnType<typeof readTaxiInputReservations>>[number]
type Hold = { release: (txid?: string) => Promise<void> }

export const COLLECT_RETRY_MS = 5_000
export const COLLECT_MAX_RETRY_MS = 300_000
export const COLLECT_ATTEMPTS = 6
export const COLLECT_CAP_BACKOFF_MS = 3_600_000
export const COLLECT_ORPHAN_MS = 600_000
/** Apart from the Taxi payment journal: a page from before collect rejects a journal holding `taxi-collect:` rows. */
export const COLLECT_JOURNAL = 'taxi-collect-reservations'

const PREFIX = 'taxi-collect:'
const ACCEPTED_KEY = 'taxiCollectAccepted'
/** When each reservation was made, so that no tab and no reload restarts its bound. */
const KEPT_KEY = 'taxiCollectKept'
/** Until when each Taxi may not take a coin again, after one it kept ran out its bound. */
const COOLING_KEY = 'taxiCollectCooling'
const outpointKey = ({ txid, vout }: Outpoint) => `${txid}:${vout}`
const fareOf = (entry: HeldEntry) => `${entry.fareSats}/${entry.asset?.fareUnits ?? '0'}`
// A claim key is `${url} ${transferId}`, and a URL holds no space.
const taxiOf = (key: string) => key.slice(0, key.indexOf(' '))
const stored = (name: string): Record<string, unknown> => {
  const value = getStorageItem<unknown>(name, {}, (raw) => JSON.parse(raw))
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}
const store = (name: string, record: Record<string, unknown>) =>
  setStorageItemSafely(name, JSON.stringify(record), `Failed to write ${name}`)
const accepted = () => stored(ACCEPTED_KEY)
const accept = (key: string, fare: string) => {
  const rest = Object.entries(accepted()).filter(([other]) => other !== key)
  store(ACCEPTED_KEY, Object.fromEntries([...rest, [key, fare]].slice(-16)))
}
const coolingUntil = (key: string) => {
  const until = Number(stored(COOLING_KEY)[taxiOf(key)]) || 0
  return until > Date.now() + COLLECT_CAP_BACKOFF_MS ? 0 : until
}
const cool = (key: string, until: number) => {
  const now = Date.now()
  const rest = Object.entries(stored(COOLING_KEY)).filter(([, at]) => Number(at) > now)
  store(COOLING_KEY, { ...Object.fromEntries(rest), [taxiOf(key)]: until })
}

export interface HeldCollectOptions {
  identity: Identity
  allowed: () => boolean
  /** Spendable coins no other flow holds. */
  getCoins: () => Promise<ExtendedVirtualCoin[]>
  /** The coin a collect holds, read again after a reload; undefined once spent. */
  findCoin: (outpoint: Outpoint) => Promise<ExtendedVirtualCoin | undefined>
  coordinate: (run: () => Promise<void>) => Promise<void>
  reservations: {
    list: () => Promise<Reservation[]>
    reserve: (id: string, coin: Outpoint, resume: boolean) => Promise<Hold>
    free: (id: string) => Promise<void>
  }
  collect: (url: string, entry: HeldEntry, coin: ExtendedVirtualCoin, identity: Identity) => Promise<string>
  /** Whether any tab recorded the release of the entry under this claim key, listed or not. */
  collected?: (key: string) => boolean
  onCollected?: (url: string, entry: HeldEntry, txid: string) => void
  onError?: (error: unknown, key: string) => void
}

export interface HeldView {
  url: string
  entry: HeldEntry
  busy: boolean
  /** Whether a coin can carry it out; undefined until checked. */
  coin?: boolean
}

export interface HeldSnapshot {
  held: ReadonlyMap<string, HeldView>
}

interface Slot {
  /** An attempt ended in CollectSent, or its reservation outlived a page. */
  sent: boolean
  attempts: number
  nextAt: number
  refused: Set<string>
  done?: boolean
  fits?: boolean
}

export const collectReservations = (
  wallet: Parameters<typeof reserveTaxiInputs>[0],
  network: string,
  serverUrl: string,
): HeldCollectOptions['reservations'] => {
  const list = () => readTaxiInputReservations(wallet, network, serverUrl, COLLECT_JOURNAL)
  const reserve = (id: string, outpoints: Outpoint[], resume: boolean) =>
    reserveTaxiInputs(wallet, network, serverUrl, id, outpoints, resume, undefined, COLLECT_JOURNAL)
  return {
    list,
    reserve: (id, { txid, vout }, resume) => reserve(id, [{ txid, vout }], resume),
    free: async (id) => {
      const entry = (await list()).find((row) => row.id === id)
      if (entry) await (await reserve(id, entry.outpoints, true)).release()
    },
  }
}

/** Collects, one at a time, what each trusted Taxi holds for this wallet: free entries by itself, others on a tap. */
export class HeldCollectQueue {
  private readonly entries = new Map<string, { url: string; entry: HeldEntry }>()
  /** Entries whose kept coin ran out its bound: their Taxi's cool-off ends once their release is recorded. */
  private readonly expired = new Set<string>()
  private readonly slots = new Map<string, Slot>()
  private readonly listeners = new Set<() => void>()
  private running?: Promise<void>
  private scheduled = false
  private revision = 0
  private busy?: string
  private timer?: ReturnType<typeof setTimeout>
  private senderKey?: string
  private alive = true
  private active = true
  private epoch = 0
  private state: HeldSnapshot = { held: new Map() }

  constructor(private readonly options: HeldCollectOptions) {}

  snapshot = (): HeldSnapshot => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Everything `url` holds for this wallet now, in full. */
  update(url: string, entries: readonly HeldEntry[]): void {
    if (!this.alive) return
    for (const [key, known] of this.entries) if (known.url === url) this.entries.delete(key)
    for (const entry of entries) {
      const key = claimKey(url, entry.transferId)
      this.entries.set(key, { url, entry })
      if (entry.releaseTxid && this.options.collected?.(key) && this.expired.delete(key)) cool(key, 0)
    }
    this.publish()
    this.wake()
  }

  /** The owner's tap on `shown`: accepts its fare, unless the Taxi has changed it since, and tries now. */
  collect(key: string, shown: HeldEntry): void {
    const known = this.entries.get(key)
    if (!known || fareOf(known.entry) !== fareOf(shown)) return
    accept(key, fareOf(shown))
    cool(key, 0)
    Object.assign(this.slot(key), { attempts: 0, nextAt: 0 })
    this.publish()
    this.wake()
  }

  setActive(active: boolean): void {
    if (!this.alive || this.active === active) return
    this.active = active
    this.epoch++
    this.wake()
  }

  wake(): void {
    this.revision++
    if (!this.alive || !this.active || this.running || this.scheduled || !this.options.allowed()) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.alive || !this.active || this.running || !this.options.allowed()) return
      const revision = this.revision
      this.running = this.drain(this.epoch)
        .catch((error) => this.report(error, ''))
        .finally(() => {
          this.running = undefined
          this.busy = undefined
          this.publish()
          if (this.revision !== revision) this.wake()
          else this.arm()
        })
    })
  }

  dispose(): void {
    this.alive = false
    this.epoch++
    clearTimeout(this.timer)
    this.listeners.clear()
  }

  private async drain(epoch: number): Promise<void> {
    const tried = new Set<string>()
    while (this.authorized(epoch)) {
      const reservations = await this.reservations()
      await this.probe(reservations).catch((error) => this.report(error, ''))
      const keys = new Set([...this.entries.keys(), ...reservations.keys()])
      const key = [...keys].find((key) => !tried.has(key) && this.decide(key, reservations.get(key)))
      if (!key) return
      tried.add(key)
      await this.options.coordinate(() => this.act(key, epoch)).catch((error) => this.report(error, key))
    }
  }

  private async reservations(): Promise<Map<string, Reservation>> {
    const rows = await this.options.reservations.list()
    const reservations = new Map(
      rows.filter(({ id }) => id.startsWith(PREFIX)).map((row) => [row.id.slice(PREFIX.length), row]),
    )
    const kept = Object.entries(stored(KEPT_KEY))
    const live = kept.filter(([key]) => reservations.has(key))
    if (live.length < kept.length) store(KEPT_KEY, Object.fromEntries(live))
    return reservations
  }

  private keptSince(key: string): number {
    const kept = stored(KEPT_KEY)
    const now = Date.now()
    // A stamp from a clock that ran ahead would hold the coin for as long again.
    if (Number.isFinite(kept[key]) && (kept[key] as number) <= now) return kept[key] as number
    store(KEPT_KEY, { ...kept, [key]: now })
    return now
  }

  private due(key: string, slot: Slot): boolean {
    return Date.now() >= Math.max(slot.nextAt, coolingUntil(key))
  }

  /** Whether a coin can carry each open entry out, for the screen's Collect action. */
  private async probe(reservations: ReadonlyMap<string, Reservation>): Promise<void> {
    const open = [...this.entries].filter(
      ([key, { entry }]) => entry.state === 'held' && entry.collectable && !reservations.has(key),
    )
    if (!open.length) return
    const [coins, senderKey] = await Promise.all([this.options.getCoins(), this.ownKey()])
    for (const [key, { entry }] of open) {
      const slot = this.slot(key)
      slot.fits = Boolean(heldCoin(entry, this.usable(coins, slot), senderKey))
    }
    this.publish()
  }

  private decide(key: string, reserved?: Reservation): 'collect' | 'free' | 'expire' | undefined {
    const slot = this.slot(key)
    const known = this.entries.get(key)
    const collected = this.options.collected?.(key)
    if (reserved?.phase === 'reserving') return 'free'
    if (reserved) {
      // Nothing a Taxi reports moves this bound: freeing the coin before a late release costs a failed spend, never funds.
      const late = Date.now() >= this.keptSince(key) + COLLECT_ORPHAN_MS ? 'expire' : undefined
      if (!known) return collected ? 'free' : late
      const { entry } = known
      if (entry.state === 'releasing' || entry.state === 'released')
        return entry.releaseTxid || collected ? 'free' : late
      if (reserved.phase === 'submitted') return collected || entry.state !== 'held' ? 'free' : late
      if (collected || entry.state !== 'held' || !entry.collectable || !this.mayCollect(key, entry)) return 'free'
      return late ?? (this.due(key, slot) ? 'collect' : undefined)
    }
    if (!known || collected || slot.done || slot.fits === false) return undefined
    const { entry } = known
    if (entry.state !== 'held' || !entry.collectable || !this.mayCollect(key, entry)) return undefined
    return this.due(key, slot) ? 'collect' : undefined
  }

  private mayCollect(key: string, entry: HeldEntry): boolean {
    return isFreeHeld(entry) || accepted()[key] === fareOf(entry)
  }

  /** Under the lock: decides again from the journal as it is now, then frees or collects. */
  private async act(key: string, epoch: number): Promise<void> {
    if (!this.authorized(epoch)) return
    const slot = this.slot(key)
    const reserved = (await this.reservations()).get(key)
    // Under the lock no tab is mid-call, so a reservation this page did not keep was left by a CollectSent or a crash.
    if (reserved?.phase === 'submitting' && !slot.sent) {
      slot.sent = true
      slot.nextAt = Math.max(slot.nextAt, Date.now() + COLLECT_RETRY_MS)
    }
    const action = this.decide(key, reserved)
    if (action === 'expire') return this.expire(key, slot)
    if (action === 'free') return (await this.unpaid(key, reserved)) ? this.expire(key, slot) : this.free(key)
    if (action !== 'collect') return
    const { entry } = this.entries.get(key)!
    this.busy = key
    this.publish()
    let coin: ExtendedVirtualCoin | undefined
    let resume = false
    if (reserved) {
      const [outpoint] = reserved.outpoints
      try {
        coin = await this.options.findCoin(outpoint)
      } catch (error) {
        // The wallet's own read failed, not the Taxi: retry soon, and count no attempt against it.
        this.report(error, key)
        slot.nextAt = Date.now() + COLLECT_RETRY_MS
        return
      }
      if (!coin) {
        // Most likely the release spent it: give the entry's state time to say so.
        await this.free(key)
        slot.nextAt = Date.now() + COLLECT_RETRY_MS
        return
      }
      resume = true
    }
    coin ??= heldCoin(entry, this.usable(await this.options.getCoins(), slot), await this.ownKey())
    slot.fits = Boolean(coin)
    if (!coin) return
    let hold: Hold
    try {
      hold = await this.options.reservations.reserve(PREFIX + key, coin, resume)
    } catch (error) {
      return this.backoff(key, slot, error)
    }
    const current = this.entries.get(key)
    if (!current || this.decide(key, (await this.reservations()).get(key)) !== 'collect') {
      if (!resume) await hold.release().catch((error) => this.report(error, key))
      return
    }
    const { url } = current
    let txid: string
    try {
      txid = await this.options.collect(
        url,
        current.entry,
        coin,
        guardedClaimIdentity(this.options.identity, () => this.authorized(epoch)),
      )
    } catch (error) {
      if (error instanceof CollectSent) slot.sent = true
      const cause = error instanceof CollectSent ? error.reason : error
      // A Taxi from before 1476025c builds a release without the coin's tweaks, which the client refuses to sign.
      const invalid =
        cause instanceof TaxiError &&
        (cause.code === 'custody_owner_coin_invalid' ||
          (cause.code === ClientErrorCode.CollectRefused && Boolean(coin.operatorKeyTweaks?.length)))
      if (invalid) slot.refused.add(outpointKey(coin))
      if (invalid || !slot.sent) await hold.release().catch((error) => this.report(error, key))
      return this.backoff(key, slot, error)
    }
    slot.done = true
    try {
      this.options.onCollected?.(url, current.entry, txid)
    } catch (error) {
      this.report(error, key)
    }
    await hold.release(txid).catch((error) => this.report(error, key))
  }

  /** A coin this wallet may have signed away comes back unspent and no record names its release: the Taxi took the
   * signature and paid nothing, so a fresh entry from it must not take another coin at once. */
  private async unpaid(key: string, reserved?: Reservation): Promise<boolean> {
    if (!reserved || reserved.phase === 'reserving' || this.options.collected?.(key)) return false
    return this.options.findCoin(reserved.outpoints[0]).then(Boolean, () => true)
  }

  private async backoff(key: string, slot: Slot, error: unknown): Promise<void> {
    this.report(error, key)
    slot.attempts++
    if (slot.attempts < COLLECT_ATTEMPTS) {
      slot.nextAt = Date.now() + Math.min(COLLECT_RETRY_MS * 2 ** (slot.attempts - 1), COLLECT_MAX_RETRY_MS)
      return
    }
    await this.expire(key, slot)
  }

  /** Frees a coin a failing or stalled Taxi kept, and lets that Taxi take none for a while. */
  private async expire(key: string, slot: Slot): Promise<void> {
    this.expired.add(key)
    await this.free(key)
    slot.attempts = 0
    if (this.expired.has(key)) cool(key, Date.now() + COLLECT_CAP_BACKOFF_MS)
  }

  private async free(key: string): Promise<void> {
    await this.options.reservations.free(PREFIX + key).catch((error) => this.report(error, key))
  }

  private usable(coins: readonly ExtendedVirtualCoin[], slot: Slot): ExtendedVirtualCoin[] {
    return coins.filter((coin) => !slot.refused.has(outpointKey(coin)))
  }

  private async ownKey(): Promise<string> {
    this.senderKey ??= hex.encode(await this.options.identity.xOnlyPublicKey())
    return this.senderKey
  }

  private slot(key: string): Slot {
    let slot = this.slots.get(key)
    if (!slot) this.slots.set(key, (slot = { sent: false, attempts: 0, nextAt: 0, refused: new Set() }))
    return slot
  }

  private arm(): void {
    clearTimeout(this.timer)
    if (!this.alive || !this.active) return
    const now = Date.now()
    const due = [...this.slots.values()].map(({ nextAt }) => nextAt)
    // A stamp a drain left past its bound names a coin that drain failed to free.
    for (const since of Object.values(stored(KEPT_KEY)))
      due.push(Math.max(Number(since) + COLLECT_ORPHAN_MS, now + COLLECT_RETRY_MS))
    for (const until of Object.values(stored(COOLING_KEY))) due.push(Number(until))
    const next = Math.min(...due.filter((at) => at > now))
    // A browser fires at once a timer set past 2^31 ms.
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.wake(), Math.min(next - now, COLLECT_CAP_BACKOFF_MS))
  }

  private authorized(epoch: number): boolean {
    return this.alive && this.active && this.epoch === epoch && this.options.allowed()
  }

  private report(error: unknown, key: string): void {
    try {
      this.options.onError?.(error, key)
    } catch {
      // A reporting callback cannot stop the next collect.
    }
  }

  private publish(): void {
    const held = new Map<string, HeldView>()
    for (const [key, { url, entry }] of this.entries) {
      held.set(key, { url, entry, busy: this.busy === key, coin: this.slots.get(key)?.fits })
    }
    this.state = { held }
    if (this.alive) for (const listener of this.listeners) listener()
  }
}
