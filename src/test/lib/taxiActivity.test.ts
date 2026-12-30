import { acceptHeldEntries } from '@arkade-taxi/client/wallet'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { translate } from '../../lib/i18n'
import { taxiWallet } from '../../lib/taxi'
import { taxiActivityTxids, taxiActivityView, useTaxiActivity, type TaxiActivity } from '../../lib/taxiActivity'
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

it.for([
  [{ state: 'locked' }, true],
  [{ state: 'locked', role: 'receiver' }, true],
  [{ state: 'locked', mode: 'sponsored' }, false],
  [{ state: 'recovering' }, true],
  [{ state: 'recovered' }, true],
  [{ state: 'recovered', role: 'receiver' }, false],
  [{ state: 'recovered', role: 'receiver', returnsTo: 'receiver' }, true],
  [{ state: 'recovered', role: 'receiver', returnsTo: 'receiver', releaseTxid: 'ab'.repeat(32) }, true],
  [{ state: 'refunded' }, true],
  [{ state: 'refunded', releaseTxid: 'ab'.repeat(32) }, true],
  [{ state: 'refunded', expectedReleaseTxid: 'ab'.repeat(32), releaseTxid: 'cd'.repeat(32) }, true],
  [{ state: 'gone' }, false],
  [{ state: 'gone', expectedReleaseTxid: 'ab'.repeat(32) }, true],
  [{ state: 'recycled' }, false],
  [{ state: 'purchased' }, false],
  [{ state: 'expired' }, false],
] as const)('checks whether %o still needs this wallet', ([fields, pending], { onTestFinished }) => {
  const { activity } = taxiWallet
  onTestFinished(activity.forget)
  activity.record(record(fields))
  expect(activity.read('regtest')).toHaveLength(1)
  expect(activity.unresolved('regtest')).toHaveLength(pending ? 1 : 0)
  expect(activity.unresolved('signet')).toHaveLength(0)
})

describe('taxiActivityView', () => {
  it.each([
    ['recovered', 'sender', undefined, 'Held by Taxi', 'pending', "The Taxi holds it for you until it's collected."],
    ['recovered', 'receiver', 'receiver', 'Held by Taxi', 'pending', "The Taxi holds it for you until it's collected."],
    ['recovered', 'receiver', undefined, 'Not claimed', 'void', 'The Taxi is holding it for the sender.'],
    ['recovering', 'sender', undefined, 'Not claimed', 'pending', 'The Taxi is taking it back to hold for you.'],
    ['recovering', 'receiver', 'receiver', 'Not claimed', 'pending', 'The Taxi is taking it back to hold for you.'],
    [
      'recovering',
      'receiver',
      undefined,
      'Not claimed',
      'pending',
      'The Taxi is taking it back to hold for the sender.',
    ],
  ] as const)(
    'reads a %s %s record returning to %s as held, never as returned',
    (state, role, returnsTo, label, tone, held) => {
      expect(read(record({ state, role, returnsTo }))).toEqual({
        label,
        tone,
        explanation: `It wasn't claimed in time. ${held}`,
      })
    },
  )

  it.each([
    ['sender', undefined, 'Returned', 'void'],
    ['receiver', 'receiver', 'Completed', 'done'],
  ] as const)(
    'reads a held %s record returning to %s as paid out once its release lands',
    (role, returnsTo, label, tone) => {
      const txid = 'ee'.repeat(32)
      expect(read(record({ role, returnsTo, expectedReleaseTxid: txid, releaseTxid: txid }))).toEqual({
        label,
        tone,
        explanation: 'The Taxi returned this payment to you.',
      })
    },
  )

  it('requires a canonical release txid and lists it with the record txids', () => {
    expect(read(record({ releaseTxid: 'not-a-txid' })).label).toBe('Held by Taxi')
    const txid = 'ee'.repeat(32)
    expect(taxiActivityTxids(record({ releaseTxid: txid }))).not.toContain(txid)
    expect(taxiActivityTxids(record({ expectedReleaseTxid: txid, releaseTxid: txid }))).toContain(txid)
  })

  it('reads a record in a state it does not know as unknown', () => {
    expect(read(record({ state: 'renamed-later' }))).toEqual({
      label: 'Unknown',
      tone: 'void',
      explanation: 'The Taxi reports a status this wallet does not recognize.',
    })
  })

  it.for(['refunded', 'recovered'])(
    'waits for a signed receiver payout after a %s report',
    (state, { onTestFinished }) => {
      const { activity } = taxiWallet
      onTestFinished(activity.forget)
      const r = record({ state, role: 'receiver', returnsTo: 'receiver' })
      const txid = 'bb'.repeat(32)
      const held = {
        owner: 'receiver' as const,
        receiverAddress: 'tark1test',
        transferId: r.transferId,
        state: 'released' as const,
        collectable: false,
        owedSats: r.units,
        fareSats: '0',
        neededSats: '0',
        expiresAt: r.createdAt + 600,
        updatedAt: r.updatedAt,
        releaseTxid: txid,
      }
      activity.record(r)
      acceptHeldEntries({
        network: r.network,
        url: r.taxiUrl,
        entries: [held],
        readActivity: activity.read,
        recordRelease: activity.recordRelease,
        update: () => {},
      })
      const outputs = [{ txid, vout: 1 }]
      activity.confirmSenderReleases(r.network, outputs)
      expect(activity.unresolved(r.network)).toHaveLength(1)
      expect(read(activity.read(r.network)[0]).tone).toBe('pending')
      expect(activity.read(r.network)[0].reportedReleaseTxid).toBeUndefined()
      activity.expectSenderRelease(r.network, r.taxiUrl, held, txid)
      expect(read(activity.read(r.network)[0]).explanation).toContain('hasn’t confirmed the payout')
      activity.confirmSenderReleases(r.network, [{ txid, vout: 0 }])
      expect(read(activity.read(r.network)[0]).tone).toBe('pending')
      activity.confirmSenderReleases(r.network, outputs)
      expect(activity.unresolved(r.network)).toHaveLength(0)
      expect(read(activity.read(r.network)[0]).label).toBe('Completed')
    },
  )

  it('distinguishes a reported refund from a payout to the wallet', ({ onTestFinished }) => {
    const { activity } = taxiWallet
    onTestFinished(activity.forget)
    const spentTxid = 'aa'.repeat(32)
    const txid = 'ee'.repeat(32)
    const current = () => read(activity.read('regtest')[0])
    activity.record(record({ state: 'refunded', spentTxid, expectedReleaseTxid: txid }))
    expect(current()).toEqual({
      label: 'Refund reported',
      tone: 'pending',
      explanation: 'The Taxi reports a refund. This wallet hasn’t confirmed the payout.',
    })
    activity.confirmSenderReleases('regtest', [
      { txid: spentTxid, vout: 1 },
      { txid, vout: 0 },
    ])
    expect(current().label).toBe('Refund reported')
    activity.confirmSenderReleases('regtest', [{ txid, vout: 1 }])
    expect(current()).toEqual({
      label: 'Returned',
      tone: 'void',
      explanation: 'The Taxi returned this payment to you.',
    })
  })

  it('does not confirm a refund to either party from a receiver status alone', () => {
    const refund = record({ role: 'receiver', state: 'refunded' })
    expect(read(refund)).toMatchObject({ label: 'Refund reported', tone: 'void' })
    expect(read({ ...refund, returnsTo: 'receiver' })).toMatchObject({ label: 'Refund reported', tone: 'pending' })
  })
})

it('updates a pending payment on local writes, remote settlement and storage clear', () => {
  localStorage.clear()
  const { result } = renderHook(() => useTaxiActivity('regtest'))
  act(() => taxiWallet.activity.record(record({ state: 'quoted' })))
  expect(result.current[0]?.state).toBe('quoted')
  localStorage.setItem('taxiActivity', JSON.stringify([record({ state: 'recycled' })]))
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'taxiActivity' }))
  })
  expect(result.current[0]?.state).toBe('recycled')
  localStorage.clear()
  act(() => {
    window.dispatchEvent(new StorageEvent('storage'))
  })
  expect(result.current).toEqual([])
})
