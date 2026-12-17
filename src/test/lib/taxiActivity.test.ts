import { describe, expect, it } from 'vitest'
import { translate } from '../../lib/i18n'
import { taxiActivityView, type TaxiActivity } from '../../lib/taxiActivity'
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
    ['sender', undefined, 'Held by Taxi', 'pending', 'The Taxi is holding it for you.'],
    ['receiver', 'receiver', 'Held by Taxi', 'pending', 'The Taxi is holding it for you.'],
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

  it('still reads a refunded send as returned', () => {
    expect(read(record({ state: 'refunded' }))).toEqual({
      label: 'Returned',
      tone: 'void',
      explanation: 'The Taxi returned this payment to you.',
    })
  })
})
