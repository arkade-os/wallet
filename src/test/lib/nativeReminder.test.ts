import { DELEGATION_EXPIRES_KEY, DELEGATION_STATUS_KEY, type IWallet } from '@arkade-os/sdk'
import { expect, it, vi } from 'vitest'
import { reminderVtxos } from '../../lib/nativeReminder'
import type { Vtxo } from '../../lib/types'
import type { OperatorInfo } from '../../providers/operator'

vi.mock('@arkade-os/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/sdk')>()),
  ExecutorContractHandler: { createScript: () => ({ pkScript: Uint8Array.of(81) }) },
}))

const operator = { signerPubkey: '01'.repeat(32), dust: 330n } as OperatorInfo
const params = {
  template: 'renewal',
  serverPubKey: '02' + operator.signerPubkey,
  owner: '02' + '00'.repeat(32),
  maxFee: '1000',
  renewalWindow: '1800',
}
const active = { [DELEGATION_STATUS_KEY]: 'active' }
const watch = { params, script: '51', metadata: active }
const wallet = (row = watch) =>
  ({
    getContractManager: async () => ({ getContracts: async () => [row] }),
    identity: { xOnlyPublicKey: async () => new Uint8Array(32) },
  }) as unknown as IWallet
const coin = { script: '51', value: 5000, expiresAt: new Date(Date.now() + 3_600_000) } as Vtxo

it('keeps uncovered, low-value and overdue renewal reminders even under a live watch', async () => {
  const manual = [
    { ...coin, script: '52' },
    { ...coin, value: 1330 },
    { ...coin, expiresAt: new Date(Date.now() + 899_000) },
    { ...coin, isSwept: true },
  ]
  expect(await reminderVtxos([coin, ...manual], wallet(), operator)).toEqual(manual)
})

it('keeps reminders when registration has expired or changed operator or cannot be read', async () => {
  const expired = { ...watch, metadata: { ...active, [DELEGATION_EXPIRES_KEY]: 1 } }
  expect(await reminderVtxos([coin], wallet(expired), operator)).toEqual([coin])
  expect(await reminderVtxos([coin], wallet(), { ...operator, signerPubkey: '03'.repeat(32) })).toEqual([coin])
  expect(await reminderVtxos([coin], {} as IWallet, operator)).toEqual([coin])
})
