import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import type { RecyclePlan, VerifiedClaim } from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
import { isFinalizedTaxiClaimConflict } from './taxiClaimConflict'

type Outpoint = { txid: string; vout: number }
type Reservation = { release: () => void | Promise<void> }
type ReservationWallet = Pick<ServiceWorkerWallet, 'identity' | 'getArkadeReader' | 'getContractManager'> & {
  reserveVtxos?: (outpoints: Outpoint[], reservationId: string) => Reservation | Promise<Reservation>
}
type TaxiInputReservation = {
  id: string
  outpoints: Outpoint[]
  phase: 'reserving' | 'submitting' | 'submitted'
  claimTxid?: string
  claimOutpoint?: Outpoint
}

const txid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const operatorScope = (serverUrl: string) => {
  const url = new URL(serverUrl)
  return `${url.origin}${url.pathname.replace(/\/$/, '')}`
}
const storageKey = async (
  wallet: ReservationWallet,
  network: string,
  serverUrl: string,
  journal = 'taxi-input-reservations',
) => {
  const prefix = `${journal}:${network}:`
  const suffix = `:${hex.encode(await wallet.identity.xOnlyPublicKey())}`
  const scope = operatorScope(serverUrl)
  const key = `${prefix}${scope}${suffix}`
  const aliases = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter(
    (candidate): candidate is string => {
      if (!candidate || candidate === key || !candidate.startsWith(prefix) || !candidate.endsWith(suffix)) return false
      try {
        return operatorScope(candidate.slice(prefix.length, -suffix.length)) === scope
      } catch {
        return false
      }
    },
  )
  if (aliases.length) {
    const merged = new Map<string, TaxiInputReservation>()
    const rank = { reserving: 0, submitting: 1, submitted: 2 }
    for (const entry of [key, ...aliases].flatMap(read)) {
      const known = merged.get(entry.id)
      if (!known) merged.set(entry.id, entry)
      else {
        if (
          JSON.stringify(known.outpoints) !== JSON.stringify(entry.outpoints) ||
          (known.claimTxid && entry.claimTxid && known.claimTxid !== entry.claimTxid) ||
          (known.claimOutpoint &&
            entry.claimOutpoint &&
            JSON.stringify(known.claimOutpoint) !== JSON.stringify(entry.claimOutpoint))
        )
          throw new Error('Taxi payment recovery records conflict')
        merged.set(entry.id, {
          ...(rank[known.phase] >= rank[entry.phase] ? known : entry),
          ...(known.claimTxid || entry.claimTxid ? { claimTxid: known.claimTxid ?? entry.claimTxid } : {}),
          ...(known.claimOutpoint || entry.claimOutpoint
            ? { claimOutpoint: known.claimOutpoint ?? entry.claimOutpoint }
            : {}),
        })
      }
    }
    localStorage.setItem(key, JSON.stringify([...merged.values()]))
    for (const alias of aliases) localStorage.removeItem(alias)
  }
  return key
}

const read = (key: string): TaxiInputReservation[] => {
  const raw = localStorage.getItem(key)
  if (!raw) return []
  const entries: unknown = JSON.parse(raw)
  if (
    !Array.isArray(entries) ||
    entries.some(
      (entry) =>
        !entry ||
        typeof entry.id !== 'string' ||
        !JOURNAL_ID.test(entry.id) ||
        !Array.isArray(entry.outpoints) ||
        !entry.outpoints.length ||
        entry.outpoints.some(
          (outpoint: Outpoint) => !txid(outpoint?.txid) || !Number.isSafeInteger(outpoint?.vout) || outpoint.vout < 0,
        ) ||
        !['reserving', 'submitting', 'submitted'].includes(entry.phase) ||
        (entry.claimTxid !== undefined && !txid(entry.claimTxid)) ||
        (entry.claimOutpoint !== undefined &&
          (!txid(entry.claimOutpoint?.txid) ||
            !Number.isSafeInteger(entry.claimOutpoint?.vout) ||
            entry.claimOutpoint.vout < 0)),
    )
  )
    throw new Error('Taxi payment recovery records are invalid')
  return entries
}

const JOURNAL_ID = /^taxi-(claim|send|collect):/

const write = (key: string, entry: TaxiInputReservation) => {
  const entries = read(key).filter((other) => other.id !== entry.id)
  localStorage.setItem(key, JSON.stringify([...entries, entry]))
}

const remove = (key: string, id: string) => {
  const entries = read(key).filter((entry) => entry.id !== id)
  if (entries.length) localStorage.setItem(key, JSON.stringify(entries))
  else localStorage.removeItem(key)
}

const releaseObserved = async (
  wallet: ReservationWallet,
  key: string,
  entry: TaxiInputReservation,
  hold: Reservation,
) => {
  if (entry.phase !== 'reserving') {
    const spent = (coins: { txid: string; vout: number; isSpent?: boolean }[]) =>
      entry.outpoints.every((outpoint) =>
        coins.some((coin) => coin.txid === outpoint.txid && coin.vout === outpoint.vout && coin.isSpent),
      )
    const reader = await wallet.getArkadeReader()
    const { vtxos } = await reader.getVtxos({ outpoints: entry.outpoints })
    const ownSpent = spent(vtxos)
    const unspent = (
      coins: {
        txid: string
        vout: number
        isSpent?: boolean
        spentBy?: string
        settledBy?: string
        isSwept?: boolean
      }[],
    ) =>
      entry.outpoints.every((outpoint) => {
        const matches = coins.filter((coin) => coin.txid === outpoint.txid && coin.vout === outpoint.vout)
        return (
          matches.length === 1 &&
          matches[0].isSpent === false &&
          !matches[0].spentBy &&
          !matches[0].settledBy &&
          !matches[0].isSwept
        )
      })
    if (
      !ownSpent &&
      (!entry.id.startsWith('taxi-claim:') ||
        !entry.claimOutpoint ||
        !unspent(vtxos) ||
        !(await isFinalizedTaxiClaimConflict(reader, entry.claimOutpoint, entry.outpoints)))
    )
      return
    const manager = await wallet.getContractManager()
    await manager.refreshOutpoints(entry.outpoints)
    const stored = await manager.getStoredContractsWithVtxos()
    const local = stored.flatMap(({ vtxos }) => vtxos)
    if (
      ownSpent
        ? !spent(local)
        : !unspent(local) || !unspent((await reader.getVtxos({ outpoints: entry.outpoints })).vtxos)
    )
      return
  }
  await hold.release()
  remove(key, entry.id)
}

export const readTaxiInputReservations = async (
  wallet: ReservationWallet,
  network: string,
  serverUrl: string,
  journal?: string,
) => read(await storageKey(wallet, network, serverUrl, journal))

export const reconcileTaxiInputReservations = async (
  wallet: ReservationWallet,
  network: string,
  serverUrl: string,
  journal?: string,
) => {
  const key = await storageKey(wallet, network, serverUrl, journal)
  const entries = read(key)
  if (!entries.length) return
  if (!wallet.reserveVtxos) throw new Error('This wallet cannot safely reserve Taxi payment inputs')
  for (const entry of entries) {
    const hold = await wallet.reserveVtxos(entry.outpoints, entry.id)
    await releaseObserved(wallet, key, entry, hold)
  }
}

export const reserveTaxiInputs = async (
  wallet: ReservationWallet,
  network: string,
  serverUrl: string,
  id: string,
  outpoints: Outpoint[],
  resume = false,
  claimOutpoint?: Outpoint,
  journal?: string,
) => {
  if (!JOURNAL_ID.test(id))
    throw new Error(`Taxi payment inputs need a taxi-claim:, taxi-send: or taxi-collect: id, not ${id}`)
  if (!wallet.reserveVtxos) throw new Error('This wallet cannot safely reserve Taxi payment inputs')
  const selected = outpoints.map(({ txid, vout }) => ({ txid, vout }))
  const originalClaim = claimOutpoint && { txid: claimOutpoint.txid, vout: claimOutpoint.vout }
  const key = await storageKey(wallet, network, serverUrl, journal)
  const known = read(key).find((entry) => entry.id === id)
  if (known && !resume) throw new Error('Check the previous Taxi payment before retrying')
  if (known && JSON.stringify(known.outpoints) !== JSON.stringify(selected))
    throw new Error('Taxi payment inputs differ from its recovery record')
  const entry: TaxiInputReservation = known ?? {
    id,
    outpoints: selected,
    phase: resume ? 'submitting' : 'reserving',
    ...(originalClaim ? { claimOutpoint: originalClaim } : {}),
  }
  write(key, entry)
  const hold = await wallet.reserveVtxos(entry.outpoints, id)
  if (entry.phase === 'reserving') entry.phase = 'submitting'
  write(key, entry)
  return {
    release: async (claimTxid?: string) => {
      if (claimTxid !== undefined && !txid(claimTxid)) throw new Error('Taxi returned an invalid claim transaction')
      // No txid drops the hold unproven: callers do so only once nothing they signed can land, or for a collect
      // freed at its bound, where a late release costs a failed spend, never funds.
      entry.phase = claimTxid ? 'submitted' : 'reserving'
      entry.claimTxid = claimTxid
      write(key, entry)
      await releaseObserved(wallet, key, entry, hold)
    },
  }
}

export const reserveTaxiClaim = (
  wallet: ReservationWallet,
  network: string,
  serverUrl: string,
  offer: VerifiedClaim,
  plan: RecyclePlan,
) => {
  const original = offer.claim.claim?.outpoint
  if (!original) throw new Error('Taxi claim recovery outpoint is unavailable')
  return reserveTaxiInputs(
    wallet,
    network,
    serverUrl,
    `taxi-claim:${offer.taxi.url}:${offer.claim.transferId}`,
    [{ txid: plan.coin.txid, vout: plan.coin.vout }],
    false,
    original,
  )
}
