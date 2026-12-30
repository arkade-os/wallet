import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { adoptCollabExits, pendingCollabExitSats, refreshCollabExits } from '../../lib/collabExits'
import { readAllTransactionActivityMetadata, saveTransactionActivityMetadata } from '../../lib/storage'
import type { Vtxo } from '../../lib/types'
import fixtures from '../fixtures.json'

const CONTRACT = fixtures.lib.address.ark[0].address
const SCRIPT = hex.encode(ArkAddress.decode(CONTRACT).pkScript)

const pending = (txid: string) =>
  saveTransactionActivityMetadata(txid, {
    destination: 'bcrt1qdest',
    networkFee: 200,
    collabExit: { address: CONTRACT, status: 'pending' },
  })

const walletAnswering = (collabExitStatus: (address: string, txid: string) => Promise<unknown>) =>
  ({ getExecutorManager: async () => ({ collabExitStatus }) }) as never

const stored = (txid: string) => readAllTransactionActivityMetadata()[txid]

beforeEach(() => localStorage.clear())

describe('adoptCollabExits', () => {
  const coin = (txid: string, script = SCRIPT) => ({ txid, vout: 0, script, value: 10_200 }) as Vtxo
  const exitRow = { script: SCRIPT, address: CONTRACT, metadata: { collabExitDestination: 'bcrt1qdest' } }
  const walletHolding = (rows: object[]) => {
    const getContracts = vi.fn(async ({ script }: { script: string[] }) =>
      rows.filter((row) => script.includes((row as typeof exitRow).script)),
    )
    return { getContracts, wallet: { getContractManager: async () => ({ getContracts }) } as never }
  }

  it('records an exit whose send never got to, so its outcome is asked for', async () => {
    const { wallet } = walletHolding([exitRow])
    await adoptCollabExits(wallet, [coin('funding'), coin('funding', '5120aa')])
    expect(stored('funding')).toMatchObject({
      destination: 'bcrt1qdest',
      collabExit: { address: CONTRACT, status: 'pending' },
    })
  })

  it('leaves a recorded exit as it is, fee and outcome included', async () => {
    saveTransactionActivityMetadata('funding', {
      networkFee: 200,
      collabExit: { address: CONTRACT, status: 'exited', txid: 'batch' },
    })
    const before = stored('funding')
    await adoptCollabExits(walletHolding([exitRow]).wallet, [coin('funding')])
    expect(stored('funding')).toEqual(before)
  })

  it('repairs a corrupt address, keeping the fee', async () => {
    saveTransactionActivityMetadata('funding', {
      networkFee: 200,
      collabExit: { address: 'garbage', status: 'pending' },
    })
    await adoptCollabExits(walletHolding([exitRow]).wallet, [coin('funding')])
    expect(stored('funding')).toMatchObject({ networkFee: 200, collabExit: { address: CONTRACT } })
  })

  it('ignores the coins of any other contract, and reads none without coins', async () => {
    const { wallet, getContracts } = walletHolding([{ ...exitRow, metadata: undefined }])
    await adoptCollabExits(wallet, [])
    expect(getContracts).not.toHaveBeenCalled()
    await adoptCollabExits(wallet, [coin('funding')])
    expect(stored('funding')).toBeUndefined()
  })

  it('does not throw when the contracts cannot be read', async () => {
    const wallet = { getContractManager: vi.fn().mockRejectedValue(new Error('worker gone')) }
    await expect(adoptCollabExits(wallet as never, [coin('funding')])).resolves.toBeUndefined()
  })
})

describe('refreshCollabExits', () => {
  it.each(['exited', 'returned'] as const)(
    'records that an exit was %s, keeping the rest of the send',
    async (status) => {
      pending('funding')
      const ask = vi.fn(async () => ({ status, txid: 'end-txid' }))

      await refreshCollabExits(walletAnswering(ask))

      expect(ask).toHaveBeenCalledWith(CONTRACT, 'funding')
      expect(stored('funding')).toMatchObject({
        destination: 'bcrt1qdest',
        networkFee: 200,
        collabExit: { address: CONTRACT, status, txid: 'end-txid' },
      })
    },
  )

  it('asks again while an exit is pending, and never once it ended', async () => {
    pending('funding')
    const ask = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'exited', txid: 'batch' })
    for (let i = 0; i < 3; i++) await refreshCollabExits(walletAnswering(ask))

    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('leaves an exit it cannot read pending, without losing the others', async () => {
    pending('unreadable')
    pending('funding')
    await refreshCollabExits(
      walletAnswering(async (_, txid) => {
        if (txid === 'unreadable') throw new Error('no such contract')
        return { status: 'exited', txid: 'batch' }
      }),
    )

    expect(stored('unreadable').collabExit?.status).toBe('pending')
    expect(stored('funding').collabExit?.status).toBe('exited')
  })

  it('leaves exits pending without an Executor, and asks for none when nothing is pending', async () => {
    const getExecutorManager = vi.fn(async () => undefined)
    await refreshCollabExits({ getExecutorManager })
    expect(getExecutorManager).not.toHaveBeenCalled()

    pending('funding')
    await refreshCollabExits({ getExecutorManager })
    expect(stored('funding').collabExit?.status).toBe('pending')
  })
})

describe('pendingCollabExitSats', () => {
  const coin = (txid: string, script: string, value: number) => ({ txid, vout: 0, script, value }) as Vtxo

  it('counts the contract’s coin alone, not the change of the same transaction', () => {
    pending('funding')
    const coins = [coin('funding', SCRIPT, 10_200), coin('funding', '5120aa', 4_000), coin('other', SCRIPT, 700)]
    expect(pendingCollabExitSats(coins, readAllTransactionActivityMetadata())).toBe(10_200)
  })

  it.each(['garbage', '', undefined as never])('skips a corrupt stored address (%s), keeping the others', (address) => {
    pending('funding')
    saveTransactionActivityMetadata('corrupt', { collabExit: { address, status: 'pending' } })
    const coins = [coin('corrupt', SCRIPT, 700), coin('funding', SCRIPT, 10_200)]
    expect(pendingCollabExitSats(coins, readAllTransactionActivityMetadata())).toBe(10_200)
  })

  it('counts nothing once the coin is gone or the exit ended', () => {
    pending('funding')
    expect(pendingCollabExitSats([], readAllTransactionActivityMetadata())).toBe(0)
    saveTransactionActivityMetadata('funding', { collabExit: { address: CONTRACT, status: 'exited', txid: 'batch' } })
    expect(pendingCollabExitSats([coin('funding', SCRIPT, 10_200)], readAllTransactionActivityMetadata())).toBe(0)
  })
})
