import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { checkTaxiPayment } from '../../lib/directTaxiSend'
import { recordTaxiActivity, type TaxiActivity } from '../../lib/taxiActivity'

const { resume } = vi.hoisted(() => ({ resume: vi.fn(async () => 'txid') }))

vi.mock('@arkade-taxi/client/wallet', async (original) => ({
  ...(await original<typeof import('@arkade-taxi/client/wallet')>()),
  createTaxiSender: () => ({ resumePendingDirectTaxi: resume }),
}))
vi.mock('../../lib/taxiActivity', async (original) => ({
  ...(await original<typeof import('../../lib/taxiActivity')>()),
  refreshTaxiActivity: async () => undefined,
}))

const wallet = {} as IWallet
const payment = (over: Partial<TaxiActivity>): TaxiActivity => ({
  role: 'sender',
  network: 'regtest',
  taxiUrl: 'https://taxi.example',
  transferId: 'transfer-1',
  units: '500',
  state: 'locking',
  createdAt: 1,
  updatedAt: 1,
  ...over,
})
const check = async (over: Partial<TaxiActivity>) => {
  const record = payment(over)
  recordTaxiActivity(record)
  await checkTaxiPayment(record, wallet, 'http://operator.local')
}

beforeEach(() => {
  localStorage.clear()
  resume.mockClear()
})

describe('checking a Taxi payment by hand', () => {
  it('frees the coins of a payment the Taxi dropped because one of them was spent elsewhere', async () => {
    await check({ state: 'expired', submissionPhase: 'failed' })
    expect(resume).toHaveBeenCalledWith(wallet, 'regtest', 'transfer-1')
  })

  it('leaves a payment alone whose submission failed while it can still go through', async () => {
    await check({ state: 'locking', submissionPhase: 'failed' })
    expect(resume).not.toHaveBeenCalled()
  })
})
