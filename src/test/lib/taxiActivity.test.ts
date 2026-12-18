import { describe, expect, it } from 'vitest'
import { translate } from '../../lib/i18n'
import type { HeldEntry } from '../../lib/heldCollect'
import {
  isTaxiReleased,
  readTaxiActivity,
  recordTaxiActivity,
  recordTaxiRelease,
  recordTaxiStatus,
  releaseTxidOf,
  taxiActivityTxids,
  taxiActivityView,
  type TaxiActivity,
} from '../../lib/taxiActivity'
import { Language } from '../../lib/types'

const record = (over: Partial<TaxiActivity>): TaxiActivity => ({
  role: 'sender',
  network: 'regtest',
  taxiUrl: 'http://localhost:3001',
  transferId: 'tr_01',
  mode: 'recycle',
  units: '5000',
  state: 'recovered',
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
  ...over,
})

const read = (r: TaxiActivity) => {
  const v = taxiActivityView(r)
  return {
    label: translate(Language.English, v.label),
    tone: v.tone,
    explanation: translate(Language.English, v.explanation),
  }
}

describe('taxiActivityView', () => {
  it.each([
    ['sender', undefined, 'Held by Taxi', 'pending', "The Taxi holds it for you until it's collected."],
    ['receiver', 'receiver', 'Held by Taxi', 'pending', "The Taxi holds it for you until it's collected."],
    ['receiver', undefined, 'Not claimed', 'void', 'The Taxi is holding it for the sender.'],
  ] as const)(
    'reads a recovered %s record returning to %s as held, never as returned',
    (role, returnsTo, label, tone, held) => {
      expect(read(record({ role, returnsTo }))).toEqual({
        label,
        tone,
        explanation: `It wasn't claimed in time. ${held}`,
      })
    },
  )

  it.each([
    ['sender', undefined, 'The Taxi is taking it back to hold for you.'],
    ['receiver', 'receiver', 'The Taxi is taking it back to hold for you.'],
    ['receiver', undefined, 'The Taxi is taking it back to hold for the sender.'],
  ] as const)('reads a recovering %s record returning to %s as taken back to hold', (role, returnsTo, held) => {
    expect(read(record({ role, returnsTo, state: 'recovering' }))).toEqual({
      label: 'Not claimed',
      tone: 'pending',
      explanation: `It wasn't claimed in time. ${held}`,
    })
  })

  it.each([
    ['sender', undefined, 'Returned', 'void'],
    ['receiver', 'receiver', 'Completed', 'done'],
  ] as const)(
    'reads a held %s record returning to %s as paid out once its release lands',
    (role, returnsTo, label, tone) => {
      expect(read(record({ role, returnsTo, releaseTxid: 'ee'.repeat(32) }))).toEqual({
        label,
        tone,
        explanation: 'The Taxi returned this payment to you.',
      })
      expect(read(record({ role, returnsTo, releaseTxid: 'not-a-txid' })).label).toBe('Held by Taxi')
      expect(taxiActivityTxids(record({ role, returnsTo, releaseTxid: 'ee'.repeat(32) }))).toContain('ee'.repeat(32))
    },
  )

  it.each(['sender', 'receiver'] as const)('reads a %s record in a state it does not know as unknown', (role) => {
    expect(read(record({ role, state: 'renamed-later' }))).toEqual({
      label: 'Unknown',
      tone: 'void',
      explanation: 'The Taxi reports a status this wallet does not recognize.',
    })
  })

  it('still reads a refunded send as returned', () => {
    expect(read(record({ state: 'refunded' }))).toEqual({
      label: 'Returned',
      tone: 'void',
      explanation: 'The Taxi returned this payment to you.',
    })
  })
})

describe('a release on a Taxi record', () => {
  it('survives the store and a later status update from a copy without it', () => {
    localStorage.clear()
    const r = record({ transferId: 'tr_09' })
    const held = { owner: 'sender', transferId: 'tr_09' } as HeldEntry
    recordTaxiActivity(r)
    recordTaxiRelease('regtest', r.taxiUrl, held, 'ee'.repeat(32))
    recordTaxiStatus(r, { transferId: 'tr_09', state: 'recovered', updatedAt: r.updatedAt + 1 } as never)

    const [stored] = readTaxiActivity('regtest')
    expect(stored.updatedAt).toBe(r.updatedAt + 1)
    expect(releaseTxidOf(stored)).toBe('ee'.repeat(32))
    expect(isTaxiReleased('regtest', `${r.taxiUrl} tr_09`)).toBe(true)
    expect(isTaxiReleased('regtest', `${r.taxiUrl} tr_10`)).toBe(false)
  })
})
